/**
 * Official `read` plugin: open an existing conversation, read its last
 * finished reply into `output/response.md` (plus `thoughts.md` when
 * `--include-thoughts`) and the files it offers into `output/files/` (unless
 * `--no-files`), close the tab (`--keep-tab` keeps it).
 */
import {
  BRIDGE_SITES,
  isBridgeSite,
  type BridgeSite,
  type ConversationOpenParams,
} from '@voyager-crew/bridge-protocol';

import {
  definePlugin,
  type ForegroundContext,
  type JobContext,
  type JobResult,
  type ParsedArgs,
} from '../../src/plugins/api';
import { SITE_LABELS } from '../../src/server/extensionState';
import { parseSiteConversationRef } from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import {
  inBridgeTab,
  openBridgeTab,
  presentResponse,
  requireReplyContent,
  responseBlock,
  saveReplyFiles,
  saveResponse,
} from '../shared/response';

export interface ReadInput {
  readonly site?: BridgeSite;
  readonly conversationId: string;
  readonly gemId?: string;
  readonly projectId?: string;
  readonly keepTab: boolean;
  /** `--no-files`: leave the files the reply offers in the site. */
  readonly noFiles?: boolean;
  /** `--include-thoughts`: save model thoughts to `thoughts.md` when present. */
  readonly includeThoughts?: boolean;
}

function parseReadSite(raw: unknown): BridgeSite | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string' && isBridgeSite(raw)) return raw;
  throw failure('bad-request', `--site must be one of ${BRIDGE_SITES.join(', ')}`);
}

async function prepare(_fg: ForegroundContext, argv: ParsedArgs): Promise<ReadInput> {
  if (argv.positionals.length !== 1) {
    throw failure('bad-request', 'usage: voyager read <conversation link or id>');
  }
  const explicitSite = parseReadSite(argv.options.site);
  const envSite = parseReadSite(process.env.VOYAGER_SITE || undefined);
  const parsed = parseSiteConversationRef(
    argv.positionals[0],
    explicitSite ?? (argv.positionals[0].includes('/') ? undefined : envSite),
  );
  if (parsed.conversationId === undefined) {
    throw failure(
      'bad-request',
      'this link does not name a conversation id to read; pass a conversation URL or id',
    );
  }
  return {
    ...(parsed.site === 'chatgpt' ? {} : { site: parsed.site }),
    conversationId: parsed.conversationId,
    ...(parsed.gemId === undefined ? {} : { gemId: parsed.gemId }),
    ...(parsed.projectId === undefined ? {} : { projectId: parsed.projectId }),
    keepTab: argv.options['keep-tab'] === true,
    ...(argv.options['no-files'] === true ? { noFiles: true } : {}),
    ...(argv.options['include-thoughts'] === true ? { includeThoughts: true } : {}),
  };
}

async function run(ctx: JobContext, input: ReadInput): Promise<JobResult> {
  const startedAt = Date.now();
  const site: BridgeSite = input.site ?? 'chatgpt';
  const openParams: ConversationOpenParams = {
    ...(site === 'chatgpt' ? {} : { site }),
    conversationId: input.conversationId,
    ...(input.gemId === undefined ? {} : { gemId: input.gemId }),
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
  };
  const opened = await openBridgeTab(ctx, openParams, input.keepTab);
  return inBridgeTab(ctx, opened.tabId, input.keepTab, async () => {
    if (!opened.ready.loggedIn) {
      throw failure('login-required', `${SITE_LABELS[site]} is not logged in`);
    }
    // Kept free of `conversationId`: that key in a checkpoint marks a sent prompt.
    await ctx.checkpoint('opened', { tabId: opened.tabId, url: opened.url });

    const read = await ctx.ops.call('turns.read', {
      conversationId: input.conversationId,
      latest: true,
    });
    requireReplyContent(read, input.conversationId, false);
    const saved = await saveResponse(ctx, read, {
      includeThoughts: input.includeThoughts === true,
    });
    await ctx.checkpoint('read', { turnKey: read.turnKey, responsePath: saved.responsePath });
    const { files, failedFiles } = await saveReplyFiles(ctx, read, saved, {
      conversationId: input.conversationId,
      assistantTurnKey: read.turnKey,
      skip: input.noFiles === true,
    });

    return {
      data: {
        ...(site === 'chatgpt' ? {} : { site }),
        conversationUrl: opened.url,
        conversationId: input.conversationId,
        responsePath: saved.responsePath,
        ...(saved.thoughtsPath === undefined ? {} : { thoughtsPath: saved.thoughtsPath }),
        turnKey: read.turnKey,
        files,
        failedFiles,
        timings: { startedAt, finishedAt: Date.now() },
        response: responseBlock(read, saved, site),
      },
    };
  });
}

export const readPlugin = definePlugin({
  name: 'read',
  apiVersion: 1,
  requiresOps: ['conversation.open', 'turns.read', 'conversation.close'],
  commands: {
    read: {
      summary:
        "Read an existing conversation's last finished reply into response.md, with its files",
      args: [
        {
          name: 'conversation',
          summary: 'a conversation link (ChatGPT/Gemini/Flow/FlowMusic/NotebookLM), or its id',
        },
      ],
      options: {
        site: {
          type: 'string',
          summary:
            'target site (chatgpt, gemini, flow, flowmusic, notebooklm); inferred from URL when omitted',
        },
        'include-thoughts': {
          type: 'boolean',
          summary: 'save model thoughts to thoughts.md alongside response.md when present',
        },
        'keep-tab': { type: 'boolean', summary: 'leave the bridge tab open afterwards' },
        'no-files': {
          type: 'boolean',
          summary: 'do not download the files the reply offers (saved under files/ otherwise)',
        },
      },
      prepare,
      run,
      present: presentResponse,
    },
  },
});
