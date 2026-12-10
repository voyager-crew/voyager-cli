/**
 * Official `ask` plugin across ChatGPT, Gemini, Google Flow, Flow Music, and NotebookLM.
 */
import type { BridgeSite, OpName } from '@voyager-crew/bridge-protocol';

import { resolvePreset } from '../../src/cli/presets';
import {
  conversationConflictKey,
  definePlugin,
  type ForegroundContext,
  type ParsedArgs,
} from '../../src/plugins/api';
import { stageAttachments } from '../../src/util/attach/stage';
import { parseSiteConversationRef } from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import { projectIdIn } from '../project/resolve';
import { EXTERNAL_CONTENT_NOTICE, presentResponse } from '../shared/response';
import { parseApproveApps } from './approval';
import { prepareDrive } from './drive';
import { parseRepo, repoPromptBlock } from './repo';
import { type AskInput, attachmentPreamble, attachTimeoutMs, runAsk } from './run';
import {
  ASK_MULTI_SITE_OPTIONS,
  optionList,
  parseGemId,
  parseMediaOptions,
  parseMode,
  parseSiteModel,
  parseThinking,
  parseTools,
  resolveAskSite,
} from './siteOptions';
import { parseTimebox, timeboxPromptBlock } from './timebox';

export { type AskInput, attachmentPreamble, attachTimeoutMs, EXTERNAL_CONTENT_NOTICE };

const PHASE_C_OPTIONS = ['out'] as const;

interface TargetRef {
  readonly conversationId?: string;
  readonly gemId?: string;
  readonly notebook?: string;
}

async function targetConversation(
  fg: ForegroundContext,
  argv: ParsedArgs,
  site: BridgeSite,
): Promise<TargetRef> {
  const chat = argv.options.chat;
  const continues = argv.options.continue === true;
  if (chat !== undefined && continues) {
    throw failure('bad-request', '--chat and --continue cannot be combined; give one');
  }
  if (typeof chat === 'string') {
    const parsed = parseSiteConversationRef(chat, site);
    return {
      ...(parsed.conversationId === undefined ? {} : { conversationId: parsed.conversationId }),
      ...(parsed.gemId === undefined ? {} : { gemId: parsed.gemId }),
      ...(site !== 'chatgpt' && (parsed.notebookId ?? parsed.projectId) !== undefined
        ? { notebook: parsed.notebookId ?? parsed.projectId }
        : {}),
    };
  }
  if (!continues) return {};
  const last = await fg.lastConversation(site);
  if (last === undefined) {
    throw failure(
      'bad-request',
      'no earlier conversation to continue: no ask or read has succeeded yet. Use --chat <link> instead',
    );
  }
  fg.note(`continuing ${last.url ?? last.conversationId}`);
  return { conversationId: last.conversationId };
}

function validateSiteCombinations(
  site: BridgeSite,
  opts: {
    readonly project?: string;
    readonly notebook?: string;
    readonly gemId?: string;
    readonly tools?: readonly string[];
    readonly thinking?: string;
    readonly tempChat: boolean;
    readonly mediaOptions?: unknown;
    readonly mode?: 'chat' | 'task';
    readonly hasChatOrContinue: boolean;
  },
): void {
  if (opts.project === '') throw failure('bad-request', '--project needs a project name or id');
  if (opts.notebook === '') throw failure('bad-request', '--notebook needs a notebook name or id');
  if ((opts.project !== undefined || opts.notebook !== undefined) && opts.hasChatOrContinue) {
    throw failure(
      'bad-request',
      '--project / --notebook opens a new chat in that workspace; --chat and --continue already name a conversation',
    );
  }
  if (site === 'chatgpt') {
    if (opts.notebook !== undefined) {
      throw failure('bad-request', '--notebook is not used with ChatGPT; use --project');
    }
    if (
      opts.gemId !== undefined ||
      opts.tools !== undefined ||
      opts.thinking !== undefined ||
      opts.tempChat ||
      opts.mediaOptions !== undefined ||
      opts.mode === 'task'
    ) {
      throw failure(
        'bad-request',
        '--gem, --tool, --thinking, --temp, --mode task, and Flow media flags are not supported on ChatGPT',
      );
    }
  }
  if (site === 'gemini' && opts.tempChat && opts.mode === 'task') {
    throw failure('mode-unavailable', 'Gemini Temporary Chat does not support task mode.');
  }
  if (site === 'flowmusic' && (opts.project !== undefined || opts.notebook !== undefined)) {
    throw failure('bad-request', '--project and --notebook are not supported on flowmusic');
  }
}

async function prepare(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  for (const name of PHASE_C_OPTIONS) {
    if (argv.options[name] !== undefined) {
      throw failure('bad-request', `--${name} is not available yet (Phase C)`);
    }
  }
  const asked = argv.positionals.join(' ').trim();
  if (asked === '') throw failure('bad-request', 'usage: voyager ask "<prompt>"');

  const site = resolveAskSite(argv);
  const preset = await resolvePreset(argv.options.preset, fg.cwd);
  const model = parseSiteModel(site, argv.options.model);
  const thinking = parseThinking(argv.options.thinking);
  const tools = parseTools(argv.options.tool);
  const mode = parseMode(argv.options.mode);
  const tempChat = argv.options.temp === true;
  const gemId = parseGemId(argv.options.gem);
  const mediaOptions = parseMediaOptions(argv);
  const project =
    typeof argv.options.project === 'string' ? argv.options.project.trim() : undefined;
  const notebook =
    typeof argv.options.notebook === 'string' ? argv.options.notebook.trim() : undefined;
  const hasChatOrContinue = argv.options.chat !== undefined || argv.options.continue === true;

  validateSiteCombinations(site, {
    project,
    notebook,
    gemId,
    tools,
    thinking,
    tempChat,
    mediaOptions,
    mode,
    hasChatOrContinue,
  });

  const target = await targetConversation(fg, argv, site);
  const finalGemId = gemId ?? target.gemId;
  const finalNotebook = notebook ?? target.notebook;

  const raw = argv.options.attach;
  const paths = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
  const attachments =
    paths.length === 0
      ? []
      : await stageAttachments(paths, { cwd: fg.cwd, stagingDir: fg.stagingDir, note: fg.note });
  const drive = await prepareDrive(fg, optionList(argv.options.drive), {
    dryRun: argv.options['dry-run'] === true,
  });
  const repo = typeof argv.options.repo === 'string' ? parseRepo(argv.options.repo) : undefined;
  const approveApps = parseApproveApps(argv.options['approve-apps']);
  if (repo !== undefined) fg.note(`repo: ChatGPT is asked to write only to ${repo.branch}`);
  const timebox = parseTimebox(argv.options.timebox);
  const prompt = [
    preset,
    asked,
    drive.block,
    repo === undefined ? '' : repoPromptBlock(repo),
    timebox === undefined ? '' : timeboxPromptBlock(timebox),
  ]
    .filter((part) => part !== '')
    .join('\n\n');

  return {
    prompt,
    keepTab: argv.options['keep-tab'] === true,
    ...(site === 'chatgpt' ? {} : { site }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(tools === undefined ? {} : { tools }),
    ...(mode === undefined ? {} : { mode }),
    ...(tempChat ? { tempChat: true } : {}),
    ...(finalGemId === undefined ? {} : { gemId: finalGemId }),
    ...(finalNotebook === undefined ? {} : { notebook: finalNotebook }),
    ...(project === undefined ? {} : { project }),
    ...(mediaOptions === undefined ? {} : { mediaOptions }),
    ...(argv.options['include-thoughts'] === true ? { includeThoughts: true } : {}),
    ...(argv.options['auto-confirm-research'] === true ? { autoConfirmResearch: true } : {}),
    ...(argv.options['no-files'] === true ? { noFiles: true } : {}),
    ...(target.conversationId === undefined ? {} : { conversationId: target.conversationId }),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(repo === undefined ? {} : { repo }),
    ...(approveApps === undefined ? {} : { approveApps }),
  };
}

function requiredOpsForAsk(input: AskInput): readonly OpName[] {
  const site: BridgeSite = input.site ?? 'chatgpt';
  const ops: OpName[] = [
    'conversation.open',
    'composer.send',
    'turns.waitReply',
    'turns.read',
    'conversation.close',
  ];
  if (site === 'chatgpt') {
    if (input.model !== 'current') ops.push('model.select');
    return ops;
  }
  const needsModel =
    (input.model !== undefined && input.model !== 'current') ||
    input.thinking !== undefined ||
    input.mediaOptions !== undefined;
  if (needsModel) ops.push('model.select');
  if (input.tools !== undefined && input.tools.length > 0) ops.push('tools.select');
  const workspaceRef = input.notebook ?? input.project;
  if (workspaceRef !== undefined && projectIdIn(workspaceRef, site) === undefined) {
    ops.push('project.list', 'project.open');
  }
  return ops;
}

export const askPlugin = definePlugin({
  name: 'ask',
  apiVersion: 1,
  requiresOps: [
    'conversation.open',
    'composer.send',
    'turns.waitReply',
    'turns.read',
    'conversation.close',
    'model.select',
  ],
  commands: {
    ask: {
      summary: 'Ask ChatGPT, Gemini, Google Flow, Flow Music, or NotebookLM and save the reply',
      args: [{ name: 'prompt', summary: 'the message to send', variadic: true }],
      options: {
        preset: {
          type: 'string',
          summary: 'prepend a built-in preset (math) or a UTF-8 text file to the prompt',
        },
        'keep-tab': { type: 'boolean', summary: 'leave the bridge tab open afterwards' },
        chat: {
          type: 'string',
          summary: 'ask in this existing conversation (site URL or id)',
        },
        project: {
          type: 'string',
          summary: 'ask in a new chat of this project (name, id, or URL)',
        },
        continue: {
          type: 'boolean',
          summary: 'ask in the conversation of the last ask or read that succeeded (per site)',
        },
        model: {
          type: 'string',
          summary:
            'model name or effort preset (ChatGPT: pro|extra-high|high|medium|instant|current; Gemini: auto|hydrogen|neon|carbon|current; Flow: nano-banana|omni|veo|current)',
        },
        drive: {
          type: 'string',
          multiple: true,
          summary:
            "file or folder to put on Google Drive with rclone and link in the prompt, for ChatGPT's Drive app (repeatable)",
        },
        repo: {
          type: 'string',
          summary:
            "GitHub repository for ChatGPT's GitHub app (owner/name[@ref]); it is asked to write only to a new chatgpt/* branch",
        },
        attach: {
          type: 'string',
          multiple: true,
          summary: 'file or folder to attach (repeatable; folders are zipped without credentials)',
        },
        timebox: {
          type: 'string',
          summary:
            'ask ChatGPT to wrap up and hand over what it has after this many minutes (70 for long Pro sandbox work)',
        },
        'dry-run': {
          type: 'boolean',
          summary: 'pack the attachments and print what would be sent, without sending',
        },
        out: { type: 'string', summary: 'also copy the outputs to this folder (Phase C)' },
        'approve-apps': {
          type: 'string',
          summary:
            "answer ChatGPT's app approval card mid-reply: always or once; without it the job stops there (exit 3)",
        },
        'no-files': {
          type: 'boolean',
          summary: 'do not download the files the reply offers (saved under files/ otherwise)',
        },
        ...ASK_MULTI_SITE_OPTIONS,
      },
      prepare,
      requiredOps: requiredOpsForAsk,
      conflictKey: (input: AskInput) =>
        input.conversationId === undefined
          ? undefined
          : conversationConflictKey(input.conversationId),
      run: runAsk,
      present: presentResponse,
    },
  },
});
