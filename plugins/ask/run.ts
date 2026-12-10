import type {
  ApprovalChoice,
  BlobRef,
  BridgeSite,
  ChatMode,
  ConversationOpenParams,
  ConversationOpenResult,
  ConversationReadyResult,
  ModelSelectOptions,
  ToolsSelectResult,
} from '@voyager-crew/bridge-protocol';
import { basename } from 'node:path';

import type { JobContext, JobResult } from '../../src/plugins/api';
import { sendOnce } from '../../src/plugins/sendGuard';
import { SITE_LABELS } from '../../src/server/extensionState';
import type { StagedAttachment } from '../../src/util/attach/stage';
import { failure } from '../../src/util/errors';
import { callProjectOp } from '../project/ops';
import { projectIdIn, resolveProject } from '../project/resolve';
import {
  inBridgeTab,
  openBridgeTab,
  requireReplyContent,
  responseBlock,
  saveReplyFiles,
  saveResponse,
} from '../shared/response';
import { waitReplyApproving } from './approval';
import { chooseSiteModel, type ModelReport, selectTools } from './model';
import { checkRepoReach, type RepoTarget } from './repo';

export interface AskInput {
  readonly prompt: string;
  readonly keepTab: boolean;
  readonly site?: BridgeSite;
  /** Ask in this existing conversation instead of a new one. */
  readonly conversationId?: string;
  readonly attachments?: readonly StagedAttachment[];
  /** ChatGPT defaults to `pro`; other sites keep page default unless specified. */
  readonly model?: string;
  readonly thinking?: string;
  readonly tools?: readonly string[];
  readonly mode?: 'chat' | 'task';
  readonly tempChat?: boolean;
  readonly gemId?: string;
  /** Resolved notebook/project ref for Gemini/Flow/NotebookLM. */
  readonly notebook?: string;
  /** Ask in a new chat of this project (a name, an id or a link). */
  readonly project?: string;
  /** Set beside the model in one `model.select`: Flow's media settings, AI Studio's run settings… */
  readonly modelOptions?: ModelSelectOptions;
  /** `tools.select` switches every tool not named off (AI Studio `--no-search`). */
  readonly toolsExclusive?: boolean;
  /** AI Studio: the model id a new chat opens with. */
  readonly openModel?: string;
  /** The name of the Flow project or NotebookLM notebook made when none is given (else from the prompt). */
  readonly workspaceName?: string;
  /** NotebookLM: files added to the notebook as sources (`project.upload`) before asking. */
  readonly sources?: readonly StagedAttachment[];
  readonly includeThoughts?: boolean;
  readonly autoConfirmResearch?: boolean;
  /** `--no-files`: leave the files the reply offers in the site. */
  readonly noFiles?: boolean;
  /** `--repo`: a reply that says the repository is out of reach fails the job. */
  readonly repo?: RepoTarget;
  /** `--approve-apps`: how to answer ChatGPT's app approval card; unset ends the job on it. */
  readonly approveApps?: ApprovalChoice;
}

/** Upload budget for the page: the transfer and upload, sized by the bytes. */
export function attachTimeoutMs(bytes: number): number {
  const mib = bytes / (1024 * 1024);
  return Math.min(10 * 60_000, Math.round(120_000 + mib * 3_000));
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** Tells the model what a zip is (spec Q11); a plain file needs no introduction. */
export function attachmentPreamble(attachments: readonly StagedAttachment[]): string {
  return attachments
    .filter((attachment) => attachment.kind === 'folder')
    .map(
      (attachment) =>
        `(${attachment.name} is a zip of the local folder ${basename(attachment.source)}, ${plural(attachment.fileCount ?? 0, 'file')}.)`,
    )
    .join('\n');
}

async function registerAll(
  ctx: JobContext,
  attachments: readonly StagedAttachment[],
): Promise<BlobRef[]> {
  const blobs: BlobRef[] = [];
  for (const attachment of attachments) {
    blobs.push(
      await ctx.blobs.register(attachment.path, {
        name: attachment.name,
        mime: attachment.mime,
        size: attachment.size,
        sha256: attachment.sha256,
      }),
    );
  }
  return blobs;
}

function defaultWorkspaceName(prompt: string): string {
  const singleLine = prompt
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = singleLine.slice(0, 60).trim();
  return clipped === '' ? 'Voyager' : clipped;
}

function buildOpenParams(
  input: AskInput,
  site: BridgeSite,
  directId: string | undefined,
): ConversationOpenParams {
  const existing = input.conversationId;
  if (site === 'chatgpt') {
    return existing === undefined ? { new: true } : { conversationId: existing };
  }
  if (existing !== undefined) {
    return {
      site,
      conversationId: existing,
      ...(input.gemId === undefined ? {} : { gemId: input.gemId }),
      ...(directId === undefined ? {} : { projectId: directId }),
    };
  }
  return {
    site,
    new: true,
    ...(input.openModel === undefined ? {} : { model: input.openModel }),
    ...(input.tempChat === true ? { tempChat: true } : {}),
    ...(input.gemId === undefined ? {} : { gemId: input.gemId }),
    ...(directId === undefined
      ? {}
      : site === 'gemini'
        ? { notebookId: directId }
        : { projectId: directId }),
  };
}

export interface AskModeReport {
  readonly requested?: 'chat' | 'task';
  readonly observed: ChatMode;
}

function buildGeminiModeReport(
  input: AskInput,
  existing: string | undefined,
  finalReady: ConversationReadyResult,
): AskModeReport {
  if (input.mode !== undefined) {
    return { requested: input.mode, observed: finalReady.mode };
  }
  if (existing !== undefined) {
    return { observed: finalReady.mode };
  }
  return { requested: 'chat', observed: finalReady.mode };
}

async function verifyReady(
  ctx: JobContext,
  input: AskInput,
  site: BridgeSite,
  opened: ConversationOpenResult,
): Promise<ConversationReadyResult> {
  if (!opened.ready.loggedIn) {
    throw failure('login-required', `${SITE_LABELS[site]} is not logged in`);
  }
  if (site === 'chatgpt') {
    if (opened.ready.mode === 'chat') return opened.ready;
    if (opened.ready.mode !== 'work') {
      const { lang, composerLabels } = opened.ready.evidence;
      throw failure(
        'mode-unknown',
        `could not confirm ChatGPT is in chat mode (page language ${JSON.stringify(lang ?? '')}, composer labels ${JSON.stringify(composerLabels ?? [])}); the mode labels have only been measured on the Chinese (zh-CN) ChatGPT interface so far`,
        { lang, composerLabels },
      );
    }
    throw failure(
      'mode-unavailable',
      input.conversationId !== undefined
        ? `conversation ${input.conversationId} is a ChatGPT Work conversation; voyager asks only in chat-mode conversations`
        : `ChatGPT is not in chat mode (${opened.ready.mode})`,
    );
  }
  const targetMode =
    input.mode ?? (site === 'gemini' && input.conversationId === undefined ? 'chat' : undefined);
  let finalReady = opened.ready;
  if (targetMode !== undefined && opened.ready.mode !== targetMode) {
    finalReady = await ctx.ops.call('conversation.ready', {
      ensureMode: targetMode,
      ...(input.tempChat === true ? { tempChat: true } : {}),
    });
  }
  if (finalReady.mode === 'work') {
    throw failure('mode-unavailable', `${SITE_LABELS[site]} is in work mode`);
  }
  return finalReady;
}

export async function runAsk(ctx: JobContext, input: AskInput): Promise<JobResult> {
  const startedAt = Date.now();
  const site: BridgeSite = input.site ?? 'chatgpt';
  if (site === 'gemini' && input.tempChat === true && input.mode === 'task') {
    throw failure('mode-unavailable', 'Gemini Temporary Chat does not support task mode.');
  }
  const attachments = input.attachments ?? [];
  const blobs = await registerAll(ctx, attachments);
  const sources = await registerAll(ctx, input.sources ?? []);
  const existing = input.conversationId;
  const targetRef = site === 'chatgpt' ? input.project : (input.notebook ?? input.project);
  const directId =
    site !== 'chatgpt' && targetRef !== undefined ? projectIdIn(targetRef, site) : undefined;
  const openParams = buildOpenParams(input, site, directId);
  const opened = await openBridgeTab(ctx, openParams, input.keepTab);

  return inBridgeTab(ctx, opened.tabId, input.keepTab, async () => {
    const finalReady = await verifyReady(ctx, input, site, opened);
    const modeReport =
      site === 'gemini' ? buildGeminiModeReport(input, existing, finalReady) : undefined;
    // Kept free of `conversationId`: that key in a checkpoint marks a sent prompt.
    await ctx.checkpoint('opened', { tabId: opened.tabId, url: opened.url });
    const workspace = await openWorkspace(ctx, input, site, opened, targetRef, directId);
    await uploadSources(ctx, site, workspace, sources);
    const result = await askInTab(ctx, input, {
      site,
      startedAt,
      blobs,
      attachments,
      existing,
      opened,
      finalReady,
      modeReport,
    });
    if (input.repo !== undefined) checkRepoReach(input.repo, result);
    return workspace === undefined || site !== 'notebooklm'
      ? result
      : { ...result, data: { ...result.data, notebookId: workspace } };
  });
}

/**
 * The project or notebook the chat goes in, opened by name or made new (Flow's
 * home and NotebookLM's list have no composer); its id, when there is one.
 */
async function openWorkspace(
  ctx: JobContext,
  input: AskInput,
  site: BridgeSite,
  opened: ConversationOpenResult,
  targetRef: string | undefined,
  directId: string | undefined,
): Promise<string | undefined> {
  const existing = input.conversationId;
  if (site === 'chatgpt' && input.project !== undefined) {
    const { projectId } = await resolveProject(ctx, input.project);
    const shown = await callProjectOp(ctx, 'project.open', { projectId, view: 'chat' });
    await ctx.checkpoint('project', { projectId, url: shown.url });
    return projectId;
  }
  if (site !== 'chatgpt' && targetRef !== undefined && directId === undefined) {
    const { projectId } = await resolveProject(ctx, targetRef, site);
    const shown = await callProjectOp(
      ctx,
      'project.open',
      { site, projectId, view: 'chat' },
      { site },
    );
    await ctx.checkpoint('project', { projectId, url: shown.url });
    return projectId;
  }
  if (
    (site === 'flow' || site === 'notebooklm') &&
    existing === undefined &&
    targetRef === undefined &&
    opened.ready.conversationId === null
  ) {
    const created = await callProjectOp(
      ctx,
      'project.create',
      { site, name: input.workspaceName ?? defaultWorkspaceName(input.prompt) },
      { site },
    );
    await ctx.checkpoint('project', { projectId: created.projectId, url: created.url });
    return created.projectId;
  }
  return directId;
}

async function uploadSources(
  ctx: JobContext,
  site: BridgeSite,
  projectId: string | undefined,
  sources: readonly BlobRef[],
): Promise<void> {
  if (sources.length === 0) return;
  if (projectId === undefined) {
    throw failure('bad-request', '--source needs a notebook to add the files to');
  }
  for (const blob of sources) {
    const uploaded = await ctx.ops.call(
      'project.upload',
      { site, projectId, blob },
      { timeoutMs: attachTimeoutMs(blob.size) },
    );
    await ctx.checkpoint(`source ${blob.name}`, { name: uploaded.uploaded.name });
  }
}

async function askInTab(
  ctx: JobContext,
  input: AskInput,
  {
    site,
    startedAt,
    blobs,
    attachments,
    existing,
    opened,
    finalReady,
    modeReport,
  }: {
    readonly site: BridgeSite;
    readonly startedAt: number;
    readonly blobs: readonly BlobRef[];
    readonly attachments: readonly StagedAttachment[];
    readonly existing: string | undefined;
    readonly opened: ConversationOpenResult;
    readonly finalReady: ConversationReadyResult;
    readonly modeReport: AskModeReport | undefined;
  },
): Promise<JobResult> {
  const { model, tools, sent } = await ctx.ops.exclusive(async () => {
    const chosen: ModelReport = await chooseSiteModel(ctx, {
      site,
      model: input.model,
      thinking: input.thinking,
      mode: input.mode ?? (site === 'gemini' && finalReady.mode === 'task' ? 'task' : undefined),
      modelOptions: input.modelOptions,
    });
    const toolsResult: ToolsSelectResult | undefined = await selectTools(
      ctx,
      input.tools,
      input.toolsExclusive === true,
    );
    if (blobs.length > 0) {
      const bytes = blobs.reduce((sum, blob) => sum + blob.size, 0);
      const attached = await ctx.ops.call(
        'composer.attach',
        { blobs },
        { timeoutMs: attachTimeoutMs(bytes) },
      );
      await ctx.checkpoint('attached', {
        names: attached.attached.map((entry) => entry.name),
        bytes,
      });
    }

    const preamble = attachmentPreamble(attachments);
    const text = preamble === '' ? input.prompt : `${input.prompt}\n\n${preamble}`;
    const confirmed = await sendOnce(ctx, {
      text,
      ...(blobs.length > 0 ? { expectAttachments: blobs.map((blob) => blob.name) } : {}),
      ...(existing === undefined ? {} : { expect: { conversationId: existing } }),
    });
    return { model: chosen, tools: toolsResult, sent: confirmed };
  });
  const sentAt = Date.now();
  if (existing !== undefined && sent.conversationId !== existing) {
    ctx.log.warn('the prompt went to another conversation than the one asked for', {
      expected: existing,
      actual: sent.conversationId,
    });
  }
  await ctx.checkpoint('sent', {
    conversationId: sent.conversationId,
    userTurnKey: sent.userTurnKey,
    url: sent.url,
    tabId: opened.tabId,
  });

  const reply = await waitReplyApproving(
    ctx,
    { conversationId: sent.conversationId, afterUserTurnKey: sent.userTurnKey, url: sent.url },
    input.approveApps,
    input.autoConfirmResearch === true,
  );
  const repliedAt = Date.now();
  // AI Studio saves a new chat only after its reply: from here on its real id is the one to use.
  const conversation = reply.conversation ?? sent;
  const ephemeral = reply.conversation === undefined && sent.ephemeral === true;
  if (reply.conversation !== undefined) await ctx.checkpoint('saved', { ...reply.conversation });
  const read = await ctx.ops.call('turns.read', {
    conversationId: conversation.conversationId,
    assistantTurnKey: reply.assistantTurnKey,
  });
  requireReplyContent(read, conversation.conversationId, true);

  const saved = await saveResponse(ctx, read, {
    includeThoughts: input.includeThoughts === true,
  });
  const { responsePath, thoughtsPath } = saved;
  await ctx.checkpoint('read', { assistantTurnKey: reply.assistantTurnKey, responsePath });
  const { files, failedFiles } = await saveReplyFiles(ctx, read, saved, {
    conversationId: conversation.conversationId,
    assistantTurnKey: reply.assistantTurnKey,
    skip: input.noFiles === true,
  });

  return {
    data: {
      ...(site === 'chatgpt' ? {} : { site }),
      ...(modeReport === undefined ? {} : { mode: modeReport }),
      conversationUrl: conversation.url,
      conversationId: conversation.conversationId,
      // A placeholder id (a temporary chat, a music session): never offered to `--continue`.
      ...(ephemeral ? { ephemeral: true } : {}),
      responsePath,
      ...(thoughtsPath === undefined ? {} : { thoughtsPath }),
      ...(tools === undefined ? {} : { tools }),
      files,
      failedFiles,
      attachments: blobs.map((blob, index) => ({
        name: blob.name,
        size: blob.size,
        sha256: blob.sha256,
        kind: attachments[index]?.kind,
        source: attachments[index]?.source,
        ...(attachments[index]?.fileCount === undefined
          ? {}
          : { fileCount: attachments[index]?.fileCount }),
      })),
      model,
      timings: {
        startedAt,
        sentAt,
        repliedAt,
        finishedAt: Date.now(),
        waitMs: reply.elapsedMs,
      },
      response: responseBlock(read, saved, site),
    },
  };
}
