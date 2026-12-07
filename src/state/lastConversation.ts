/**
 * The conversation of the last job that succeeded per site (`last-conversation.json`,
 * 0600), for `voyager ask --continue`. Serve writes it when such a job ends,
 * so a `--no-wait` run counts too; the foreground only reads it.
 * ChatGPT's entry is kept at the top level for backward compatibility alongside `sites`.
 */
import { isBridgeSite, validateOpParams, type BridgeSite } from '@voyager-crew/bridge-protocol';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isErrno, readJsonFile, removeFile, writeJsonAtomic } from '../util/files';
import { isRecord } from '../util/isRecord';
import type { StatePaths } from './paths';
import { isAlive } from './singleInstance';

const LOCK_GRACE_MS = 10_000;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_INITIAL_BACKOFF_MS = 5;
const LOCK_MAX_BACKOFF_MS = 50;
const OWNER_FILE = 'owner';
const LINK_FALLBACK_ERRNOS: ReadonlySet<string> = new Set(['EXDEV', 'EPERM', 'ENOSYS']);

const inProcessQueues = new Map<string, Promise<void>>();

export interface LastConversation {
  readonly conversationId: string;
  readonly url?: string;
  readonly jobId: string;
  readonly command: string;
  readonly at: number;
  readonly site?: BridgeSite;
}

export interface RecordLockOptions {
  readonly staleMs?: number;
  readonly timeoutMs?: number;
}

interface LockOwner {
  readonly pid?: number;
  readonly token?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withInProcessQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inProcessQueues.get(key) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const next = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const chained = previous.then(() => next);
  inProcessQueues.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    releaseQueue();
    if (inProcessQueues.get(key) === chained) {
      inProcessQueues.delete(key);
    }
  }
}

function parseLockOwner(content: string): LockOwner | undefined {
  const trimmed = content.trim();
  if (trimmed === '') return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) return undefined;
      const pid =
        typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
          ? parsed.pid
          : undefined;
      const token =
        typeof parsed.token === 'string' && parsed.token !== '' ? parsed.token : undefined;
      return pid === undefined && token === undefined ? undefined : { pid, token };
    } catch {
      return undefined;
    }
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    const pid = Number(trimmed.slice(0, colon));
    const token = trimmed.slice(colon + 1);
    return Number.isInteger(pid) && pid > 0
      ? { pid, ...(token === '' ? {} : { token }) }
      : undefined;
  }
  const pid = Number(trimmed);
  return Number.isInteger(pid) && pid > 0 ? { pid } : undefined;
}

async function readLockSnapshot(lockPath: string): Promise<
  | {
      readonly kind: 'missing';
    }
  | {
      readonly kind: 'present';
      readonly isDirectory: boolean;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly content: string | undefined;
      readonly owner: LockOwner | undefined;
    }
> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { kind: 'missing' };
    throw error;
  }
  const metadataPath = info.isDirectory() ? join(lockPath, OWNER_FILE) : lockPath;
  let content: string | undefined;
  try {
    content = await readFile(metadataPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT') && !info.isDirectory()) return { kind: 'missing' };
    content = undefined;
  }
  const owner = content === undefined ? undefined : parseLockOwner(content);
  return {
    kind: 'present',
    isDirectory: info.isDirectory(),
    ino: info.ino,
    mtimeMs: info.mtimeMs,
    content,
    owner,
  };
}

function classifySnapshot(
  snapshot: Exclude<Awaited<ReturnType<typeof readLockSnapshot>>, { kind: 'missing' }>,
  graceMs: number,
): 'live' | 'stale' | 'grace' {
  const pid = snapshot.owner?.pid;
  if (pid !== undefined) {
    // Never evict a lock whose owning process is still alive, regardless of age.
    return isAlive(pid) ? 'live' : 'stale';
  }
  return Date.now() - snapshot.mtimeMs >= graceMs ? 'stale' : 'grace';
}

function anyErrno(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof Error && codes.has(String((error as NodeJS.ErrnoException).code ?? ''));
}

async function publishAtomicLock(
  lockPath: string,
  ownerJson: string,
  token: string,
): Promise<boolean> {
  const tmpPath = `${lockPath}.tmp.${process.pid}.${token}`;
  const handle = await open(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(ownerJson);
  } finally {
    await handle.close();
  }
  try {
    await link(tmpPath, lockPath);
    return true;
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return false;
    if (anyErrno(error, LINK_FALLBACK_ERRNOS)) {
      try {
        await writeFile(lockPath, ownerJson, { flag: 'wx', mode: 0o600 });
        return true;
      } catch (wxError) {
        if (isErrno(wxError, 'EEXIST')) return false;
        throw wxError;
      }
    }
    throw error;
  } finally {
    await removeFile(tmpPath).catch(() => undefined);
  }
}

/** Release `lockPath` only when its owner payload matches `expectedToken`. */
export async function releaseLockIfOwned(
  lockPath: string,
  expectedToken: string,
): Promise<boolean> {
  const snapshot = await readLockSnapshot(lockPath).catch(() => ({ kind: 'missing' as const }));
  if (snapshot.kind === 'missing' || snapshot.owner?.token !== expectedToken) return false;
  const releasing = `${lockPath}.releasing.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await rename(lockPath, releasing);
  } catch (error) {
    return isErrno(error, 'ENOENT');
  }
  const moved = await readLockSnapshot(releasing).catch(() => ({ kind: 'missing' as const }));
  if (moved.kind === 'present' && moved.owner?.token !== expectedToken) {
    // Only possible if an external actor swapped the path mid-rename: restore instead of deleting.
    await rename(releasing, lockPath).catch(() => undefined);
    return false;
  }
  await rm(releasing, { recursive: true, force: true });
  return true;
}

/**
 * Evict a verified stale lock via atomic rename only if it still matches the
 * expected token/inode, so a replacement lock can never be removed.
 */
export async function evictStaleLockIfMatching(
  lockPath: string,
  expected: { readonly token?: string; readonly ino?: number; readonly graceMs?: number },
): Promise<boolean> {
  const graceMs = expected.graceMs ?? LOCK_GRACE_MS;
  const snapshot = await readLockSnapshot(lockPath).catch(() => ({ kind: 'missing' as const }));
  if (snapshot.kind === 'missing') return true;
  if (expected.ino !== undefined && snapshot.ino !== expected.ino) return false;
  if (expected.token !== undefined && snapshot.owner?.token !== expected.token) return false;
  if (classifySnapshot(snapshot, graceMs) !== 'stale') return false;

  const staleTarget = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await rename(lockPath, staleTarget);
  } catch (error) {
    return isErrno(error, 'ENOENT');
  }
  const moved = await readLockSnapshot(staleTarget).catch(() => ({ kind: 'missing' as const }));
  if (
    moved.kind === 'present' &&
    ((expected.token !== undefined && moved.owner?.token !== expected.token) ||
      (expected.ino !== undefined && moved.ino !== expected.ino))
  ) {
    await rename(staleTarget, lockPath).catch(() => undefined);
    return false;
  }
  await rm(staleTarget, { recursive: true, force: true });
  return true;
}

async function acquireRecoveryToken(
  recoveryPath: string,
  graceMs: number,
): Promise<string | undefined> {
  const token = randomBytes(12).toString('hex');
  const ownerJson = `${JSON.stringify({ pid: process.pid, token })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await publishAtomicLock(recoveryPath, ownerJson, token)) return token;
    const snapshot = await readLockSnapshot(recoveryPath).catch(() => ({
      kind: 'missing' as const,
    }));
    if (snapshot.kind === 'missing') continue;
    if (classifySnapshot(snapshot, graceMs) !== 'stale') return undefined;
    await evictStaleLockIfMatching(recoveryPath, {
      token: snapshot.owner?.token,
      ino: snapshot.ino,
      graceMs,
    });
  }
  return undefined;
}

async function recoverStaleLock(lockPath: string, graceMs: number): Promise<boolean> {
  const recoveryPath = `${lockPath}.recover`;
  const recoveryToken = await acquireRecoveryToken(recoveryPath, graceMs);
  if (recoveryToken === undefined) return false;
  try {
    const snapshot = await readLockSnapshot(lockPath).catch(() => ({
      kind: 'missing' as const,
    }));
    if (snapshot.kind === 'missing') return true;
    if (classifySnapshot(snapshot, graceMs) !== 'stale') return false;
    return await evictStaleLockIfMatching(lockPath, {
      token: snapshot.owner?.token,
      ino: snapshot.ino,
      graceMs,
    });
  } finally {
    await releaseLockIfOwned(recoveryPath, recoveryToken).catch(() => undefined);
  }
}

async function acquireFileLock(
  lockPath: string,
  options: RecordLockOptions = {},
): Promise<() => Promise<void>> {
  const graceMs = options.staleMs ?? LOCK_GRACE_MS;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const token = randomBytes(12).toString('hex');
  const ownerJson = `${JSON.stringify({ pid: process.pid, token })}\n`;
  const deadline = Date.now() + timeoutMs;
  let backoffMs = LOCK_INITIAL_BACKOFF_MS;

  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  while (true) {
    if (await publishAtomicLock(lockPath, ownerJson, token)) {
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await releaseLockIfOwned(lockPath, token);
      };
    }

    if (await recoverStaleLock(lockPath, graceMs)) continue;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`timed out waiting for last-conversation lock ${lockPath}`);
    }
    const jitter = Math.floor(Math.random() * 5);
    await delay(Math.min(backoffMs + jitter, remaining));
    backoffMs = Math.min(backoffMs * 2, LOCK_MAX_BACKOFF_MS);
  }
}

async function withLock<T>(
  targetPath: string,
  options: RecordLockOptions | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return withInProcessQueue(targetPath, async () => {
    const release = await acquireFileLock(`${targetPath}.lock`, options);
    try {
      return await fn();
    } finally {
      await release();
    }
  });
}

function parseEntry(raw: unknown, fallbackSite?: BridgeSite): LastConversation | undefined {
  if (!isRecord(raw) || typeof raw.conversationId !== 'string') return undefined;
  if (!validateOpParams('conversation.open', { conversationId: raw.conversationId }).ok) {
    return undefined;
  }
  const site = isBridgeSite(raw.site) ? raw.site : fallbackSite;
  return {
    conversationId: raw.conversationId,
    ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
    ...(site === undefined ? {} : { site }),
    jobId: typeof raw.jobId === 'string' ? raw.jobId : '',
    command: typeof raw.command === 'string' ? raw.command : '',
    at: typeof raw.at === 'number' ? raw.at : 0,
  };
}

async function readRawFile(paths: StatePaths): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readJsonFile(paths.lastConversation);
    return isRecord(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function readSitesMap(
  raw: Record<string, unknown> | undefined,
): Partial<Record<BridgeSite, LastConversation>> {
  const sites: Partial<Record<BridgeSite, LastConversation>> = {};
  if (raw !== undefined && isRecord(raw.sites)) {
    for (const [key, value] of Object.entries(raw.sites)) {
      if (!isBridgeSite(key)) continue;
      const entry = parseEntry(value, key);
      if (entry !== undefined) sites[key] = entry;
    }
  }
  // Preserve legacy top-level ChatGPT entry if `sites.chatgpt` is absent.
  const top = parseEntry(raw);
  if (top !== undefined) {
    const topSite = top.site ?? 'chatgpt';
    sites[topSite] ??= { ...top, site: topSite };
  }
  return sites;
}

export async function recordLastConversation(
  paths: StatePaths,
  entry: LastConversation,
  lockOptions?: RecordLockOptions,
): Promise<void> {
  await withLock(paths.lastConversation, lockOptions, async () => {
    const site = entry.site ?? 'chatgpt';
    const existing = await readRawFile(paths);
    const sites = readSitesMap(existing);
    const stored: LastConversation = { ...entry, ...(entry.site === undefined ? {} : { site }) };
    const nextSites: Partial<Record<BridgeSite, LastConversation>> = {
      ...sites,
      [site]: { ...stored, site },
    };
    const top = site === 'chatgpt' ? stored : (sites.chatgpt ?? parseEntry(existing));
    const payload = top !== undefined ? { ...top, sites: nextSites } : { sites: nextSites };
    await writeJsonAtomic(paths.lastConversation, payload);
  });
}

/** The recorded conversation for `site` (default ChatGPT), or undefined when absent/unreadable. */
export async function readLastConversation(
  paths: StatePaths,
  site: BridgeSite = 'chatgpt',
): Promise<LastConversation | undefined> {
  const raw = await readRawFile(paths);
  if (raw === undefined) return undefined;
  if (isRecord(raw.sites) && isRecord(raw.sites[site])) {
    const entry = parseEntry(raw.sites[site], site);
    if (entry !== undefined) return entry;
  }
  const top = parseEntry(raw);
  if (top !== undefined && (top.site ?? 'chatgpt') === site) return top;
  return undefined;
}
