/**
 * Site detection and option parsing for multi-site `voyager ask`
 * (`chatgpt`, `gemini`, `flow`, `flowmusic`, `notebooklm`).
 */
import {
  BRIDGE_SITES,
  isBridgeSite,
  MAX_TOOLS_SELECT,
  validateOpParams,
  type BridgeSite,
  type ModelSelectOptions,
} from '@voyager-crew/bridge-protocol';

import type { OptionDef, ParsedArgs } from '../../src/plugins/api';
import { inferSiteFromUrl } from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import { inferProjectSite } from '../project/resolve';
import { parseAskModel } from './model';

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export const ASK_MODES = ['chat', 'task'] as const;
export type AskMode = (typeof ASK_MODES)[number];

export const ASK_MULTI_SITE_OPTIONS: Readonly<Record<string, OptionDef>> = {
  site: {
    type: 'string',
    summary:
      'target site: chatgpt (default), gemini, flow, flowmusic, or notebooklm (also VOYAGER_SITE)',
  },
  thinking: {
    type: 'string',
    summary: 'Gemini thinking level: low, medium, or high',
  },
  tool: {
    type: 'string',
    multiple: true,
    summary:
      'Gemini tool to enable (repeatable: search, canvas, deep-research, image, video, music, learning)',
  },
  mode: {
    type: 'string',
    summary:
      'conversation mode: chat or task (new Gemini chats default to chat; --mode task opts into Task mode)',
  },
  temp: {
    type: 'boolean',
    summary: 'open a temporary chat (Gemini; chat mode only, incompatible with --mode task)',
  },
  gem: {
    type: 'string',
    summary: 'Gemini Gem id or URL',
  },
  notebook: {
    type: 'string',
    summary: 'NotebookLM or Gemini notebook name, UUID, or URL',
  },
  media: {
    type: 'string',
    summary: 'Flow media mode: image, video, or audio',
  },
  'video-type': {
    type: 'string',
    summary: 'Flow video generation mode: frames or ingredients',
  },
  ratio: {
    type: 'string',
    summary: 'Flow aspect ratio (e.g. 16:9, 9:16, 1:1)',
  },
  duration: {
    type: 'string',
    summary: 'Flow video duration (e.g. 4s, 6s, 8s, 15s)',
  },
  count: {
    type: 'string',
    summary: 'Flow output count (1 to 4)',
  },
  'agent-mode': {
    type: 'boolean',
    summary: 'enable Flow agent mode',
  },
  'include-thoughts': {
    type: 'boolean',
    summary: 'save model thoughts to thoughts.md alongside response.md when present',
  },
  'auto-confirm-research': {
    type: 'boolean',
    summary: 'automatically confirm Gemini Deep Research plan when prompted',
  },
};

export function optionList(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
}

function parseExplicitSite(raw: unknown, label: string): BridgeSite | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw === 'string' && isBridgeSite(raw)) return raw;
  throw failure('bad-request', `${label} must be one of ${BRIDGE_SITES.join(', ')}`);
}

function hasFlowFlags(argv: ParsedArgs): boolean {
  const o = argv.options;
  return (
    o.media !== undefined ||
    o['video-type'] !== undefined ||
    o.ratio !== undefined ||
    o.duration !== undefined ||
    o.count !== undefined ||
    o['agent-mode'] === true
  );
}

function hasGeminiFlags(argv: ParsedArgs): boolean {
  const o = argv.options;
  return o.gem !== undefined || o.tool !== undefined || o.thinking !== undefined || o.temp === true;
}

export function resolveAskSite(argv: ParsedArgs): BridgeSite {
  const explicit = parseExplicitSite(argv.options.site, '--site');
  if (explicit !== undefined) return explicit;

  if (typeof argv.options.chat === 'string') {
    const fromChat = inferSiteFromUrl(argv.options.chat);
    if (fromChat !== undefined) return fromChat;
  }
  if (typeof argv.options.gem === 'string') {
    const fromGem = inferSiteFromUrl(argv.options.gem);
    if (fromGem !== undefined) return fromGem;
  }
  if (typeof argv.options.notebook === 'string') {
    const fromNb = inferProjectSite(argv.options.notebook);
    if (fromNb === 'gemini' || fromNb === 'notebooklm') return fromNb;
  }
  if (typeof argv.options.project === 'string') {
    const fromProj = inferProjectSite(argv.options.project);
    if (fromProj !== undefined) return fromProj;
  }

  if (hasFlowFlags(argv)) return 'flow';
  if (hasGeminiFlags(argv)) return 'gemini';
  if (argv.options.notebook !== undefined) return 'notebooklm';

  const envSite = parseExplicitSite(process.env.VOYAGER_SITE, 'VOYAGER_SITE');
  return envSite ?? 'chatgpt';
}

export function parseSiteModel(site: BridgeSite, raw: unknown): string | undefined {
  if (site === 'chatgpt') return parseAskModel(raw);
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '' || raw.trim().length > 200) {
    throw failure('bad-request', '--model must be a non-empty model name');
  }
  return raw.trim();
}

export function parseThinking(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && (THINKING_LEVELS as readonly string[]).includes(raw)) return raw;
  throw failure('bad-request', `--thinking must be one of ${THINKING_LEVELS.join(', ')}`);
}

export function parseMode(raw: unknown): AskMode | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && (ASK_MODES as readonly string[]).includes(raw)) {
    return raw as AskMode;
  }
  throw failure('bad-request', `--mode must be one of ${ASK_MODES.join(', ')}`);
}

export function parseTools(raw: unknown): string[] | undefined {
  const list = optionList(raw).map((t) => t.trim());
  if (list.length === 0) return undefined;
  if (list.length > MAX_TOOLS_SELECT) {
    throw failure('bad-request', `at most ${MAX_TOOLS_SELECT} --tool flags may be passed`);
  }
  for (const tool of list) {
    if (tool === '' || tool.length > 128) {
      throw failure('bad-request', `--tool ${JSON.stringify(tool)} is invalid`);
    }
  }
  return list;
}

export function parseGemId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw failure('bad-request', '--gem needs a Gem id or URL');
  }
  const text = raw.trim();
  let gemId = text;
  if (text.includes('/')) {
    const withScheme = /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
    let url: URL;
    try {
      url = new URL(withScheme);
    } catch {
      throw failure('bad-request', `invalid --gem URL: ${JSON.stringify(raw)}`);
    }
    const match = /^(?:\/u\/[^/]+)?\/gem\/([^/]+)/.exec(url.pathname);
    if (url.hostname !== 'gemini.google.com' || !match) {
      throw failure('bad-request', `not a Gemini Gem URL: ${JSON.stringify(raw)}`);
    }
    gemId = decodeURIComponent(match[1]);
  }
  if (!validateOpParams('conversation.open', { site: 'gemini', new: true, gemId }).ok) {
    throw failure('bad-request', `invalid --gem id: ${JSON.stringify(gemId)}`);
  }
  return gemId;
}

export function parseMediaOptions(argv: ParsedArgs): ModelSelectOptions | undefined {
  const o = argv.options;
  const mediaMode = o.media;
  if (
    mediaMode !== undefined &&
    mediaMode !== 'image' &&
    mediaMode !== 'video' &&
    mediaMode !== 'audio'
  ) {
    throw failure('bad-request', '--media must be image, video, or audio');
  }
  const videoType = o['video-type'];
  if (videoType !== undefined && videoType !== 'frames' && videoType !== 'ingredients') {
    throw failure('bad-request', '--video-type must be frames or ingredients');
  }
  const aspectRatio = typeof o.ratio === 'string' ? o.ratio.trim() : undefined;
  if (o.ratio !== undefined && (aspectRatio === '' || aspectRatio!.length > 16)) {
    throw failure('bad-request', '--ratio must be 1 to 16 characters');
  }
  const duration = typeof o.duration === 'string' ? o.duration.trim() : undefined;
  if (o.duration !== undefined && (duration === '' || duration!.length > 16)) {
    throw failure('bad-request', '--duration must be 1 to 16 characters');
  }
  let count: number | undefined;
  if (o.count !== undefined) {
    const parsed = Number(o.count);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 4) {
      throw failure('bad-request', '--count must be an integer from 1 to 4');
    }
    count = parsed;
  }
  const agentMode = o['agent-mode'] === true ? true : undefined;
  if (
    mediaMode === undefined &&
    videoType === undefined &&
    aspectRatio === undefined &&
    duration === undefined &&
    count === undefined &&
    agentMode === undefined
  ) {
    return undefined;
  }
  return {
    ...(mediaMode === undefined ? {} : { mediaMode }),
    ...(videoType === undefined ? {} : { videoType }),
    ...(aspectRatio === undefined ? {} : { aspectRatio }),
    ...(duration === undefined ? {} : { duration }),
    ...(count === undefined ? {} : { count }),
    ...(agentMode === undefined ? {} : { agentMode }),
  };
}
