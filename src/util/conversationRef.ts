/**
 * Conversation and workspace references across supported Voyager bridge sites
 * (`chatgpt`, `gemini`, `flow`, `flowmusic`, `notebooklm`, `aistudio`). Anything malformed
 * or from an unrecognized host is refused here before a tab opens.
 */
import {
  NOTEBOOK_ID_PATTERN,
  validateOpParams,
  type BridgeSite,
} from '@voyager-crew/bridge-protocol';

import { failure } from './errors';

export interface ParsedConversationRef {
  readonly site: BridgeSite;
  readonly conversationId?: string;
  readonly gemId?: string;
  readonly notebookId?: string;
  readonly projectId?: string;
  readonly url?: string;
}

const CHATGPT_HOSTS: ReadonlySet<string> = new Set(['chatgpt.com', 'chat.openai.com']);
const FLOWMUSIC_HOSTS: ReadonlySet<string> = new Set(['flowmusic.app', 'www.flowmusic.app']);
const NOTEBOOKLM_HOSTS: ReadonlySet<string> = new Set([
  'notebook.google.com',
  'notebooklm.google.com',
]);

const CHATGPT_PATH = /^(?:\/u\/[^/]+)?(?:\/g\/[^/]+)?\/c\/([^/]+)\/?$/;
const GEMINI_APP_PATH = /^(?:\/u\/[^/]+)?\/app\/([^/]+)\/?$/;
const GEMINI_GEM_PATH = /^(?:\/u\/[^/]+)?\/gem\/([^/]+)(?:\/([^/]+))?\/?$/;
const NOTEBOOK_PATH = /^(?:\/u\/[^/]+)?\/notebook\/([^/]+)\/?$/;
const FLOW_PROJECT_PATH = /^(?:\/u\/[^/]+)?\/project\/([^/]+)\/?$/;
const FLOWMUSIC_PREFIXED_PATH = /^\/(?:session|track|chat|c|song|project)\/([^/]+)\/?$/;
/** A saved AI Studio chat; `new_chat` and `new_music` are not saved yet. */
const AISTUDIO_PROMPT_PATH = /^(?:\/u\/[^/]+)?\/prompts\/([^/]+)\/?$/;
const FLOWMUSIC_BARE_PATH = /^\/([^/]+)\/?$/;
const FLOWMUSIC_RESERVED_SEGMENTS: ReadonlySet<string> = new Set([
  'session',
  'track',
  'chat',
  'c',
  'song',
  'project',
]);

const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function usableId(id: string): boolean {
  if (id.startsWith('local-')) return false;
  return validateOpParams('conversation.open', { conversationId: id }).ok;
}

function decodePart(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function parseUrl(raw: string): URL | undefined {
  const withScheme = /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.port !== '') return undefined;
  return url;
}

export function siteForHostname(hostname: string): BridgeSite | undefined {
  const host = hostname.toLowerCase();
  if (CHATGPT_HOSTS.has(host)) return 'chatgpt';
  if (host === 'gemini.google.com') return 'gemini';
  if (host === 'flow.google.com') return 'flow';
  if (FLOWMUSIC_HOSTS.has(host)) return 'flowmusic';
  if (NOTEBOOKLM_HOSTS.has(host)) return 'notebooklm';
  if (host === 'aistudio.google.com') return 'aistudio';
  return undefined;
}

/** Infer site from a URL string if it targets a known bridge host. */
export function inferSiteFromUrl(raw: string): BridgeSite | undefined {
  const text = raw.trim();
  if (!text.includes('/') && !text.includes('.')) return undefined;
  const url = parseUrl(text);
  return url === undefined ? undefined : siteForHostname(url.hostname);
}

function fromSiteUrl(url: URL): ParsedConversationRef | undefined {
  const site = siteForHostname(url.hostname);
  if (site === undefined) return undefined;
  const href = url.href;

  if (site === 'chatgpt') {
    const match = CHATGPT_PATH.exec(url.pathname);
    const id = match ? decodePart(match[1]) : undefined;
    return id !== undefined && usableId(id) ? { site, conversationId: id, url: href } : undefined;
  }

  if (site === 'gemini') {
    const app = GEMINI_APP_PATH.exec(url.pathname);
    if (app) {
      const id = decodePart(app[1]);
      return id !== undefined && usableId(id) ? { site, conversationId: id, url: href } : undefined;
    }
    const gem = GEMINI_GEM_PATH.exec(url.pathname);
    if (gem) {
      const gemId = decodePart(gem[1]);
      const convId = gem[2] === undefined ? undefined : decodePart(gem[2]);
      if (gemId === undefined || !usableId(gemId)) return undefined;
      if (gem[2] !== undefined && (convId === undefined || !usableId(convId))) return undefined;
      return {
        site,
        gemId,
        ...(convId === undefined ? {} : { conversationId: convId }),
        url: href,
      };
    }
    const notebook = NOTEBOOK_PATH.exec(url.pathname);
    if (notebook) {
      const id = decodePart(notebook[1]);
      if (id === undefined || !usableId(id)) return undefined;
      return {
        site,
        notebookId: id,
        ...(NOTEBOOK_ID_PATTERN.test(id) ? { projectId: id } : {}),
        url: href,
      };
    }
    return undefined;
  }

  if (site === 'flow') {
    const match = FLOW_PROJECT_PATH.exec(url.pathname);
    const id = match ? decodePart(match[1]) : undefined;
    if (id === undefined || !NOTEBOOK_ID_PATTERN.test(id)) return undefined;
    return { site, projectId: id, conversationId: id, url: href };
  }

  if (site === 'flowmusic') {
    const prefixed = FLOWMUSIC_PREFIXED_PATH.exec(url.pathname);
    if (prefixed) {
      const id = decodePart(prefixed[1]);
      return id !== undefined && usableId(id) ? { site, conversationId: id, url: href } : undefined;
    }
    const bare = FLOWMUSIC_BARE_PATH.exec(url.pathname);
    const id = bare ? decodePart(bare[1]) : undefined;
    return id !== undefined && !FLOWMUSIC_RESERVED_SEGMENTS.has(id) && usableId(id)
      ? { site, conversationId: id, url: href }
      : undefined;
  }

  if (site === 'aistudio') {
    const match = AISTUDIO_PROMPT_PATH.exec(url.pathname);
    const id = match ? decodePart(match[1]) : undefined;
    return id !== undefined && id !== 'new_chat' && usableId(id)
      ? { site, conversationId: id, url: href }
      : undefined;
  }

  const notebook = NOTEBOOK_PATH.exec(url.pathname);
  const id = notebook ? decodePart(notebook[1]) : undefined;
  if (id === undefined || !NOTEBOOK_ID_PATTERN.test(id)) return undefined;
  return { site, notebookId: id, projectId: id, conversationId: id, url: href };
}

/** Parse a site-aware conversation/workspace link or bare id. */
export function parseSiteConversationRef(
  raw: string,
  expectedSite?: BridgeSite,
): ParsedConversationRef {
  const text = raw.trim();
  if (text.includes('/')) {
    const url = parseUrl(text);
    const parsed = url === undefined ? undefined : fromSiteUrl(url);
    if (parsed !== undefined) {
      if (expectedSite !== undefined && parsed.site !== expectedSite) {
        throw failure(
          'bad-request',
          `link targets ${parsed.site}, not ${expectedSite}: ${JSON.stringify(raw)}`,
        );
      }
      return parsed;
    }
  } else if (expectedSite === undefined || expectedSite === 'chatgpt') {
    if (BARE_UUID.test(text)) {
      return { site: 'chatgpt', conversationId: text.toLowerCase() };
    }
  } else if (SAFE_ID.test(text) && usableId(text)) {
    const id = BARE_UUID.test(text) ? text.toLowerCase() : text;
    if (expectedSite === 'flow') {
      return {
        site: 'flow',
        conversationId: id,
        ...(NOTEBOOK_ID_PATTERN.test(id) ? { projectId: id } : {}),
      };
    }
    if (expectedSite === 'notebooklm') {
      return {
        site: 'notebooklm',
        conversationId: id,
        notebookId: id,
        ...(NOTEBOOK_ID_PATTERN.test(id) ? { projectId: id } : {}),
      };
    }
    return { site: expectedSite, conversationId: id };
  }

  const target = expectedSite ?? 'ChatGPT';
  throw failure(
    'bad-request',
    `not a ${target} conversation: ${JSON.stringify(raw)}. Give a conversation link (chatgpt.com/c/<id>, gemini.google.com/app/<id>, flow.google.com/project/<uuid>, flowmusic.app/session/<id>, notebooklm.google.com/notebook/<uuid>, aistudio.google.com/prompts/<id>) or id`,
  );
}

/** The ChatGPT conversation id `raw` names, or a `bad-request` failure that says what is accepted. */
export function parseConversationRef(raw: string): string {
  const parsed = parseSiteConversationRef(raw, 'chatgpt');
  if (parsed.conversationId === undefined) {
    throw failure(
      'bad-request',
      `not a ChatGPT conversation: ${JSON.stringify(raw)}. Give a link like https://chatgpt.com/c/<id> (or /g/<gpt>/c/<id>), or the conversation id`,
    );
  }
  return parsed.conversationId;
}
