/**
 * The conversation of the last job that succeeded per site (`last-conversation.json`,
 * 0600), for `voyager ask --continue`. Serve writes it when such a job ends,
 * so a `--no-wait` run counts too; the foreground only reads it.
 * ChatGPT's entry is kept at the top level for backward compatibility alongside `sites`.
 */
import { isBridgeSite, validateOpParams, type BridgeSite } from '@voyager-crew/bridge-protocol';

import { readJsonFile, writeJsonAtomic } from '../util/files';
import { isRecord } from '../util/isRecord';
import type { StatePaths } from './paths';

export interface LastConversation {
  readonly conversationId: string;
  readonly url?: string;
  readonly jobId: string;
  readonly command: string;
  readonly at: number;
  readonly site?: BridgeSite;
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
): Promise<void> {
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
