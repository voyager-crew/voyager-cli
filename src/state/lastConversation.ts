/**
 * The conversation of the last job that succeeded per site (`last-conversation.json`,
 * 0600), for `voyager ask --continue`. Serve writes it when such a job ends,
 * so a `--no-wait` run counts too; the foreground only reads it.
 * ChatGPT's entry is kept at the top level for backward compatibility alongside `sites`.
 */
import { isBridgeSite, validateOpParams, type BridgeSite } from '@voyager-crew/bridge-protocol';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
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

function parseLockPid(content: string): number | undefined {
  const trimmed = content.trim();
  if (trimmed === '') return undefined;
  const colon = trimmed.indexOf(':');
  const raw = colon > 0 ? trimmed.slice(0, colon) : trimmed;
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

async function classifyLock(
  lockPath: string,
  graceMs: number,
): Promise<'missing' | 'live' | 'stale' | 'grace'> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    return isErrno(error, 'ENOENT') ? 'missing' : 'grace';
  }
  const metadataPath = info.isDirectory() ? join(lockPath, OWNER_FILE) : lockPath;
  let content: string | undefined;
  try {
    content = await readFile(metadataPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT') && !info.isDirectory()) return 'missing';
    content = undefined;
  }
  if (content !== undefined) {
    const pid = parseLockPid(content);
    if (pid !== undefined) {
      // Never evict a lock whose owning process is still alive, regardless of age.
      return isAlive(pid) ? 'live' : 'stale';
    }
  }
  // Only unreadable/unparseable locks expire after a grace period.
  return Date.now() - info.mtimeMs >= graceMs ? 'stale' : 'grace';
}

async function evictByRename(lockPath: string): Promise<boolean> {
  const staleTarget = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    await rename(lockPath, staleTarget);
  } catch (error) {
    return isErrno(error, 'ENOENT');
  }
  await rm(staleTarget, { recursive: true, force: true });
  return true;
}

async function acquireRecoveryToken(
  recoveryPath: string,
  graceMs: number,
): Promise<string | undefined> {
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(
        recoveryPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        await handle.writeFile(`${token}\n`);
      } finally {
        await handle.close();
      }
      return token;
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
    }
    const status = await classifyLock(recoveryPath, graceMs);
    if (status === 'missing') continue;
    if (status !== 'stale') return undefined;
    await evictByRename(recoveryPath);
  }
  return undefined;
}

async function recoverStaleLock(lockPath: string, graceMs: number): Promise<boolean> {
  const recoveryPath = `${lockPath}.recover`;
  const token = await acquireRecoveryToken(recoveryPath, graceMs);
  if (token === undefined) return false;
  try {
    const status = await classifyLock(lockPath, graceMs);
    if (status === 'missing') return true;
    if (status !== 'stale') return false;
    return await evictByRename(lockPath);
  } finally {
    const current = await readFile(recoveryPath, 'utf8').catch(() => undefined);
    if (current?.trim() === token) {
      await removeFile(recoveryPath).catch(() => undefined);
    }
  }
}

async function writeOwnerMetadata(lockPath: string, ownerValue: string): Promise<void> {
  const tmpOwner = join(lockPath, `.${OWNER_FILE}.${randomBytes(4).toString('hex')}.tmp`);
  const handle = await open(
    tmpOwner,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(`${ownerValue}\n`);
  } finally {
    await handle.close();
  }
  await rename(tmpOwner, join(lockPath, OWNER_FILE));
}

async function acquireDirLock(
  lockPath: string,
  options: RecordLockOptions = {},
): Promise<() => Promise<void>> {
  const graceMs = options.staleMs ?? LOCK_GRACE_MS;
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const ownerValue = `${process.pid}:${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let backoffMs = LOCK_INITIAL_BACKOFF_MS;

  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  while (true) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      try {
        await writeOwnerMetadata(lockPath, ownerValue);
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        try {
          const current = (await readFile(join(lockPath, OWNER_FILE), 'utf8')).trim();
          if (current !== ownerValue) return;
          const releasing = `${lockPath}.releasing.${process.pid}.${randomBytes(4).toString('hex')}`;
          await rename(lockPath, releasing);
          await rm(releasing, { recursive: true, force: true });
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) throw error;
        }
      };
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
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
    const release = await acquireDirLock(`${targetPath}.lock`, options);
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
