/**
 * Official `ask` plugin: ChatGPT. The Google sites have a command each (`../sites`).
 */
import { resolvePreset } from '../../src/cli/presets';
import {
  conversationConflictKey,
  definePlugin,
  type ForegroundContext,
  type ParsedArgs,
} from '../../src/plugins/api';
import { stageAttachments } from '../../src/util/attach/stage';
import { inferSiteFromUrl, parseSiteConversationRef } from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import { EXTERNAL_CONTENT_NOTICE, presentResponse } from '../shared/response';
import { parseApproveApps } from './approval';
import { prepareDrive } from './drive';
import { parseAskModel } from './model';
import { parseRepo, repoPromptBlock } from './repo';
import { type AskInput, attachmentPreamble, attachTimeoutMs, runAsk } from './run';
import { parseTimebox, timeboxPromptBlock } from './timebox';

export { type AskInput, attachmentPreamble, attachTimeoutMs, EXTERNAL_CONTENT_NOTICE };

const PHASE_C_OPTIONS = ['out'] as const;

function optionList(raw: unknown): string[] {
  return (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(String);
}

async function targetConversation(
  fg: ForegroundContext,
  argv: ParsedArgs,
): Promise<string | undefined> {
  const chat = argv.options.chat;
  const continues = argv.options.continue === true;
  if (chat !== undefined && continues) {
    throw failure('bad-request', '--chat and --continue cannot be combined; give one');
  }
  if (typeof chat === 'string') {
    const site = inferSiteFromUrl(chat);
    if (site !== undefined && site !== 'chatgpt') {
      throw failure('bad-request', `that is a ${site} link: ask there with voyager ${site} --chat`);
    }
    return parseSiteConversationRef(chat, 'chatgpt').conversationId;
  }
  if (!continues) return undefined;
  const last = await fg.lastConversation('chatgpt');
  if (last === undefined) {
    throw failure(
      'bad-request',
      'no earlier conversation to continue: no ask or read has succeeded yet. Use --chat <link> instead',
    );
  }
  fg.note(`continuing ${last.url ?? last.conversationId}`);
  return last.conversationId;
}

async function prepare(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  for (const name of PHASE_C_OPTIONS) {
    if (argv.options[name] !== undefined) {
      throw failure('bad-request', `--${name} is not available yet (Phase C)`);
    }
  }
  const asked = argv.positionals.join(' ').trim();
  if (asked === '') throw failure('bad-request', 'usage: voyager ask "<prompt>"');

  const preset = await resolvePreset(argv.options.preset, fg.cwd);
  const model = parseAskModel(argv.options.model);
  const project =
    typeof argv.options.project === 'string' ? argv.options.project.trim() : undefined;
  if (project === '') throw failure('bad-request', '--project needs a project name or id');
  if (
    project !== undefined &&
    (argv.options.chat !== undefined || argv.options.continue === true)
  ) {
    throw failure(
      'bad-request',
      '--project opens a new chat in that project; --chat and --continue already name a conversation',
    );
  }
  const conversationId = await targetConversation(fg, argv);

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
    model,
    ...(project === undefined ? {} : { project }),
    ...(argv.options['include-thoughts'] === true ? { includeThoughts: true } : {}),
    ...(argv.options['no-files'] === true ? { noFiles: true } : {}),
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(repo === undefined ? {} : { repo }),
    ...(approveApps === undefined ? {} : { approveApps }),
  };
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
      summary: 'Ask ChatGPT and save the reply',
      args: [{ name: 'prompt', summary: 'the message to send', variadic: true }],
      options: {
        preset: {
          type: 'string',
          summary: 'prepend a built-in preset (math) or a UTF-8 text file to the prompt',
        },
        'keep-tab': { type: 'boolean', summary: 'leave the bridge tab open afterwards' },
        chat: {
          type: 'string',
          summary: 'ask in this existing conversation (link or id)',
        },
        project: {
          type: 'string',
          summary: 'ask in a new chat of this project (name, id, or URL)',
        },
        continue: {
          type: 'boolean',
          summary: 'ask in the conversation of the last ask or read that succeeded',
        },
        model: {
          type: 'string',
          summary: "pro (default), extra-high, high, medium, instant, or current (keep the page's)",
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
        'include-thoughts': {
          type: 'boolean',
          summary: 'save the thinking the page shows to thoughts.md beside response.md',
        },
      },
      prepare,
      conflictKey: (input: AskInput) =>
        input.conversationId === undefined
          ? undefined
          : conversationConflictKey(input.conversationId),
      run: runAsk,
      present: presentResponse,
    },
  },
});
