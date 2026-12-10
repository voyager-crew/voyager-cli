/**
 * The foreground helpers every site command shares: the prompt from `--prompt`
 * or the words after the command, staged files, `--chat` / `--continue`, flag
 * checks that fail before anything is submitted, and the ops a job will call.
 */
import {
  MAX_TOOLS_SELECT,
  type BridgeSite,
  type ModelSelectOptions,
  type OpName,
  validateOpParams,
} from '@voyager-crew/bridge-protocol';

import type { ForegroundContext, OptionDef, ParsedArgs } from '../../src/plugins/api';
import { SITE_LABELS } from '../../src/server/extensionState';
import { type StagedAttachment, stageAttachments } from '../../src/util/attach/stage';
import {
  type ParsedConversationRef,
  parseSiteConversationRef,
} from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import { projectIdIn } from '../project/resolve';

/** The ops a job with `input` calls on its site, checked when it is submitted. */
export function siteOps(input: AskInput): OpName[] {
  const site = input.site ?? 'chatgpt';
  const workspace = input.notebook ?? input.project;
  const named = workspace !== undefined && projectIdIn(workspace, site) === undefined;
  const creates =
    (site === 'flow' || site === 'notebooklm') &&
    workspace === undefined &&
    input.conversationId === undefined;
  const picksModel =
    (input.model !== undefined && input.model !== 'current') ||
    input.thinking !== undefined ||
    input.modelOptions !== undefined;
  return [
    'conversation.open',
    'composer.send',
    'turns.waitReply',
    'turns.read',
    'conversation.close',
    ...(picksModel ? (['model.select'] as const) : []),
    ...((input.tools?.length ?? 0) > 0 || input.toolsExclusive === true
      ? (['tools.select'] as const)
      : []),
    ...(input.attachments === undefined ? [] : (['composer.attach'] as const)),
    ...(named ? (['project.list', 'project.open'] as const) : []),
    ...(creates ? (['project.create'] as const) : []),
    ...(input.sources === undefined ? [] : (['project.upload'] as const)),
  ];
}

export const COMMON_OPTIONS: Readonly<Record<string, OptionDef>> = {
  prompt: {
    type: 'string',
    summary: 'the message to send (or give it as words after the command)',
  },
  attach: {
    type: 'string',
    multiple: true,
    summary: 'file or folder to attach (repeatable; folders are zipped without credentials)',
  },
  'keep-tab': { type: 'boolean', summary: 'leave the bridge tab open afterwards' },
  'no-files': {
    type: 'boolean',
    summary: 'do not download the files the reply offers (saved under files/ otherwise)',
  },
  'dry-run': { type: 'boolean', summary: 'stage the files and print the job input, send nothing' },
};

export function conversationOptions(site: BridgeSite): Readonly<Record<string, OptionDef>> {
  const label = SITE_LABELS[site];
  return {
    chat: {
      type: 'string',
      summary: `ask in this existing ${label} conversation (a link or its id)`,
    },
    continue: {
      type: 'boolean',
      summary: `ask in the conversation of the last ${label} job that succeeded`,
    },
  };
}

export function optionList(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
}

/** The prompt from `--prompt` or the words after the command: exactly one of them. */
function promptOf(argv: ParsedArgs, command: string): string {
  const words = argv.positionals.join(' ').trim();
  const flag = argv.options.prompt;
  if (typeof flag === 'string' && words !== '') {
    throw failure('bad-request', 'give the prompt once: --prompt "<text>" or as words, not both');
  }
  const prompt = typeof flag === 'string' ? flag.trim() : words;
  if (prompt === '') {
    throw failure('bad-request', `usage: voyager ${command} --prompt "<prompt>" [options]`);
  }
  return prompt;
}

/** A trimmed, non-empty string option of at most `maxLength` characters, or undefined when absent. */
export function textOption(argv: ParsedArgs, name: string, maxLength: number): string | undefined {
  const raw = argv.options[name];
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (text === '') throw failure('bad-request', `--${name} needs a value`);
  if (text.length > maxLength) {
    throw failure('bad-request', `--${name} is too long (at most ${maxLength} characters)`);
  }
  return text;
}

/** One of `allowed`, or undefined when the option is absent. */
export function choiceOption<T extends string>(
  argv: ParsedArgs,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const raw = argv.options[name];
  if (raw === undefined) return undefined;
  const value = String(raw).trim().toLowerCase();
  const found = allowed.find((choice) => choice === value);
  if (found === undefined) {
    throw failure(
      'bad-request',
      `--${name} must be one of ${allowed.join(', ')} (got ${String(raw)})`,
    );
  }
  return found;
}

/** Each `--tool`, lowercased; with `allowed`, anything else is refused here. */
export function toolList(argv: ParsedArgs, allowed?: readonly string[]): string[] {
  const tools = [
    ...new Set(optionList(argv.options.tool).map((tool) => tool.trim().toLowerCase())),
  ];
  if (tools.length > MAX_TOOLS_SELECT) {
    throw failure('bad-request', `at most ${MAX_TOOLS_SELECT} --tool flags may be passed`);
  }
  for (const tool of tools) {
    if (tool === '') throw failure('bad-request', '--tool needs a value');
    if (allowed !== undefined && !allowed.includes(tool)) {
      throw failure('bad-request', `--tool must be one of ${allowed.join(', ')} (got ${tool})`);
    }
  }
  return tools;
}

/** Files and folders staged for upload, or undefined when none were given. */
export async function stagedFiles(
  fg: ForegroundContext,
  raw: unknown,
): Promise<StagedAttachment[] | undefined> {
  const paths = optionList(raw);
  if (paths.length === 0) return undefined;
  return stageAttachments(paths, { cwd: fg.cwd, stagingDir: fg.stagingDir, note: fg.note });
}

/** `--chat <link|id>` or `--continue` (the last succeeded job on this site); neither is a new conversation. */
export async function siteConversation(
  fg: ForegroundContext,
  argv: ParsedArgs,
  site: BridgeSite,
): Promise<ParsedConversationRef | undefined> {
  const chat = argv.options.chat;
  const continues = argv.options.continue === true;
  if (chat !== undefined && continues) {
    throw failure('bad-request', '--chat and --continue cannot be combined; give one');
  }
  if (typeof chat === 'string') return parseSiteConversationRef(chat, site);
  if (!continues) return undefined;
  const last = await fg.lastConversation(site);
  if (last === undefined) {
    throw failure(
      'bad-request',
      `no earlier ${SITE_LABELS[site]} conversation to continue; use --chat <link> instead`,
    );
  }
  fg.note(`continuing ${last.url ?? last.conversationId}`);
  return { site, conversationId: last.conversationId };
}

/** `--project` / `--notebook`: a workspace by name, id or link; refused beside `--chat` / `--continue`. */
export function workspaceOption(argv: ParsedArgs, name: string): string | undefined {
  const workspace = textOption(argv, name, 512);
  if (workspace !== undefined && (argv.options.chat !== undefined || argv.options.continue)) {
    throw failure(
      'bad-request',
      `--${name} opens a new chat in that workspace; --chat and --continue already name a conversation`,
    );
  }
  return workspace;
}

/** What every site command reads the same way. */
export async function commonInput(
  fg: ForegroundContext,
  argv: ParsedArgs,
  site: BridgeSite,
): Promise<AskInput> {
  const prompt = promptOf(argv, site);
  const attachments = await stagedFiles(fg, argv.options.attach);
  return defined({
    site,
    prompt,
    keepTab: argv.options['keep-tab'] === true,
    attachments,
    noFiles: argv.options['no-files'] === true ? true : undefined,
    // The page's thinking, when it shows any, is kept beside the reply.
    includeThoughts: true,
  });
}

/** `fields` without the undefined ones, as the job input is stored. */
export function defined<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

/** The settings set beside the model, or undefined when none was asked for. */
export function modelOptions(options: ModelSelectOptions): ModelSelectOptions | undefined {
  const set = defined(options);
  return Object.keys(set).length > 0 ? set : undefined;
}

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;

/** `--count`: how many to make at once, 1 to `max`. */
export function countOption(argv: ParsedArgs, max: number): number | undefined {
  const raw = argv.options.count;
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  const count = Number(text);
  if (!/^\d+$/.test(text) || count < 1 || count > max) {
    throw failure('bad-request', `--count must be a whole number from 1 to ${max} (got ${text})`);
  }
  return count;
}

/** `--aspect` as a ratio like 16:9. */
export function aspectOption(argv: ParsedArgs): string | undefined {
  const aspect = textOption(argv, 'aspect', 16);
  if (aspect !== undefined && !/^\d{1,4}:\d{1,4}$/.test(aspect)) {
    throw failure('bad-request', `--aspect must be a ratio like 16:9 (got ${aspect})`);
  }
  return aspect;
}

/** `--gem`: a Gem id or its gemini.google.com/gem/<id> link. */
export function gemOption(argv: ParsedArgs): string | undefined {
  const text = textOption(argv, 'gem', 512);
  if (text === undefined) return undefined;
  let gemId = text;
  if (text.includes('/')) {
    let url: URL | undefined;
    try {
      url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      url = undefined;
    }
    const match = url && /^(?:\/u\/[^/]+)?\/gem\/([^/]+)/.exec(url.pathname);
    if (url?.hostname !== 'gemini.google.com' || !match) {
      throw failure('bad-request', `not a Gemini Gem link: ${JSON.stringify(text)}`);
    }
    gemId = decodeURIComponent(match[1]);
  }
  if (!validateOpParams('conversation.open', { site: 'gemini', new: true, gemId }).ok) {
    throw failure('bad-request', `invalid --gem id: ${JSON.stringify(gemId)}`);
  }
  return gemId;
}
