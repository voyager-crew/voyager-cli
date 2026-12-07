import type { OpName, ProjectFile, ProjectView } from '@voyager-crew/bridge-protocol';

import type {
  FinishedJob,
  ForegroundContext,
  JobContext,
  JobResult,
  ParsedArgs,
} from '../../src/plugins/api';
import { SITE_LABELS } from '../../src/server/extensionState';
import { type StagedAttachment, stageAttachments } from '../../src/util/attach/stage';
import { failure } from '../../src/util/errors';
import { attachTimeoutMs } from '../ask/index';
import { inBridgeTab, openBridgeTab } from '../shared/response';
import { fingerprintOf, rememberUpload } from './fingerprints';
import { callProjectOp } from './ops';
import { inferProjectSite, projectIdIn, type ProjectSite, resolveProject } from './resolve';

export const PROJECT_ACTIONS = ['list', 'create', 'open', 'files', 'upload', 'remove'] as const;
export type ProjectAction = (typeof PROJECT_ACTIONS)[number];

export interface ProjectInput {
  readonly action: ProjectAction;
  readonly site?: ProjectSite;
  /** The project or notebook as given: a name, an id or a link. */
  readonly project?: string;
  /** `create`: the new project's name; `remove`: the file's name. */
  readonly name?: string;
  readonly view?: ProjectView;
  readonly upload?: StagedAttachment;
  readonly keepTab: boolean;
}

export interface ProjectCommandConfig {
  readonly commandName: string;
  readonly defaultSite: ProjectSite;
  readonly allowedSites: readonly ProjectSite[];
  readonly usage: string;
}

export function requiredOpsForProject(input: ProjectInput): readonly OpName[] {
  const site = input.site ?? 'chatgpt';
  const base: OpName[] = ['conversation.open', 'conversation.close'];
  switch (input.action) {
    case 'list':
      return [...base, 'project.list'];
    case 'create':
      return [...base, 'project.create'];
    case 'open': {
      const needsList =
        input.project !== undefined && projectIdIn(input.project, site) === undefined;
      return needsList ? [...base, 'project.list', 'project.open'] : [...base, 'project.open'];
    }
    case 'files':
      return [...base, 'project.files'];
    case 'upload':
      return [...base, 'project.upload'];
    case 'remove':
      return [...base, 'project.remove'];
  }
}

function needArgs(argv: ParsedArgs, count: number, commandName: string, usage: string): string[] {
  const rest = argv.positionals.slice(1);
  if (rest.length !== count || rest.some((arg) => arg.trim() === '')) {
    throw failure('bad-request', `usage: voyager ${commandName} ${usage}`);
  }
  return rest;
}

function resolveSiteOption(
  argv: ParsedArgs,
  refArg: string | undefined,
  config: ProjectCommandConfig,
): ProjectSite {
  const raw = argv.options.site;
  if (raw !== undefined) {
    const found = config.allowedSites.find((site) => site === raw);
    if (found === undefined) {
      throw failure('bad-request', `--site must be one of ${config.allowedSites.join(', ')}`);
    }
    return found;
  }
  if (refArg !== undefined) {
    const inferred = inferProjectSite(refArg);
    if (inferred !== undefined && config.allowedSites.includes(inferred)) return inferred;
  }
  return config.defaultSite;
}

function parseViewOption(raw: unknown): ProjectView | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'chat' || raw === 'sources') return raw;
  throw failure('bad-request', '--view must be chat or sources');
}

async function confirmRemoval(
  fg: ForegroundContext,
  argv: ParsedArgs,
  project: string,
  name: string,
): Promise<void> {
  if (argv.options.yes === true) return;
  if (fg.confirm === undefined) {
    throw failure(
      'bad-request',
      `not removed: removing ${JSON.stringify(name)} from a project is immediate and cannot be undone; without a terminal to confirm on, pass --yes`,
      { reason: 'confirmation-required' },
    );
  }
  const yes = await fg.confirm(
    `Remove ${JSON.stringify(name)} from ${JSON.stringify(project)}? It deletes at once and cannot be undone.`,
  );
  if (!yes) throw failure('cancelled', `not removed: ${name} stays`);
}

export async function prepareProjectCommand(
  fg: ForegroundContext,
  argv: ParsedArgs,
  config: ProjectCommandConfig,
): Promise<ProjectInput> {
  const action = PROJECT_ACTIONS.find((known) => known === argv.positionals[0]);
  if (action === undefined) throw failure('bad-request', config.usage);
  const keepTab = argv.options['keep-tab'] === true;
  const view = parseViewOption(argv.options.view);
  const siteField = (site: ProjectSite) => (site === 'chatgpt' ? {} : { site });

  switch (action) {
    case 'list': {
      needArgs(argv, 0, config.commandName, 'list');
      const site = resolveSiteOption(argv, undefined, config);
      return { action, ...siteField(site), keepTab };
    }
    case 'create': {
      const name = argv.positionals.slice(1).join(' ').trim();
      if (name === '' || /[\r\n]/.test(name)) {
        throw failure(
          'bad-request',
          `usage: voyager ${config.commandName} create <name> (one line)`,
        );
      }
      const site = resolveSiteOption(argv, undefined, config);
      return { action, ...siteField(site), name, keepTab };
    }
    case 'open': {
      const [project] = needArgs(
        argv,
        1,
        config.commandName,
        'open <project> [--view chat|sources]',
      );
      const site = resolveSiteOption(argv, project, config);
      return { action, ...siteField(site), project, view: view ?? 'chat', keepTab };
    }
    case 'files': {
      const [project] = needArgs(argv, 1, config.commandName, 'files <project>');
      const site = resolveSiteOption(argv, project, config);
      return { action, ...siteField(site), project, keepTab };
    }
    case 'upload': {
      const [project, path] = needArgs(
        argv,
        2,
        config.commandName,
        'upload <project> <file|folder>',
      );
      const site = resolveSiteOption(argv, project, config);
      const [upload] = await stageAttachments([path], {
        cwd: fg.cwd,
        stagingDir: fg.stagingDir,
        note: fg.note,
      });
      return { action, ...siteField(site), project, upload, keepTab };
    }
    case 'remove': {
      const [project, name] = needArgs(argv, 2, config.commandName, 'remove <project> <file name>');
      const site = resolveSiteOption(argv, project, config);
      await confirmRemoval(fg, argv, project, name);
      return { action, ...siteField(site), project, name, keepTab };
    }
  }
}

function listed(files: readonly ProjectFile[], name: string): number {
  return files.filter((file) => file.name === name).length;
}

async function uploadFile(
  ctx: JobContext,
  site: ProjectSite,
  projectId: string,
  staged: StagedAttachment,
): Promise<Readonly<Record<string, unknown>>> {
  const { name } = staged;
  const blob = await ctx.blobs.register(staged.path, {
    name,
    mime: staged.mime,
    size: staged.size,
    sha256: staged.sha256,
  });
  const siteParam = site === 'chatgpt' ? {} : { site };
  const callOpt = site === 'chatgpt' ? undefined : { site };
  if (ctx.ops.supports('project.open', callOpt)) {
    await callProjectOp(ctx, 'project.open', { ...siteParam, projectId, view: 'sources' }, callOpt);
  }
  let present = false;
  let known: Awaited<ReturnType<typeof fingerprintOf>> | undefined;
  if (ctx.ops.supports('project.files', callOpt)) {
    const { files } = await callProjectOp(
      ctx,
      'project.files',
      { ...siteParam, projectId },
      callOpt,
    );
    known = await fingerprintOf(ctx.state, projectId, name);
    present = listed(files, name) > 0;
    if (present && known?.sha256 === staged.sha256) {
      return { outcome: 'unchanged', name, sha256: staged.sha256, files };
    }
    if (present) {
      await callProjectOp(ctx, 'project.remove', { ...siteParam, projectId, name }, callOpt);
      await rememberUpload(ctx.state, projectId, name, undefined);
      await ctx.checkpoint('removed-old', { projectId, name });
    }
  }
  const uploaded = await callProjectOp(
    ctx,
    'project.upload',
    { ...siteParam, projectId, blob },
    { timeoutMs: attachTimeoutMs(blob.size), ...callOpt },
  );
  if (listed(uploaded.files, name) !== 1) {
    throw failure('unverified', `the project does not list ${name} exactly once after the upload`);
  }
  await rememberUpload(ctx.state, projectId, name, {
    sha256: staged.sha256,
    size: staged.size,
    source: staged.source,
    at: Date.now(),
  });
  return {
    outcome: present ? 'replaced' : 'uploaded',
    name,
    sha256: staged.sha256,
    size: staged.size,
    kind: staged.kind,
    source: staged.source,
    ...(staged.fileCount === undefined ? {} : { fileCount: staged.fileCount }),
    replacedUnknown: present && known === undefined,
    files: uploaded.files,
  };
}

async function act(
  ctx: JobContext,
  input: ProjectInput,
): Promise<Readonly<Record<string, unknown>>> {
  const site: ProjectSite = input.site ?? 'chatgpt';
  const siteParam = site === 'chatgpt' ? {} : { site };
  const callOpt = site === 'chatgpt' ? undefined : { site };

  if (input.action === 'list') {
    const { projects } = await callProjectOp(ctx, 'project.list', siteParam, callOpt);
    return { projects };
  }
  if (input.action === 'create') {
    const name = input.name ?? '';
    if (ctx.ops.supports('project.list', callOpt)) {
      const { projects } = await callProjectOp(ctx, 'project.list', siteParam, callOpt);
      const same = projects.filter((project) => project.name === name);
      if (same.length > 0) {
        throw failure(
          'bad-request',
          `a project named ${JSON.stringify(name)} already exists (${same.map((project) => project.projectId).join(', ')}); not creating another`,
          { ids: same.map((project) => project.projectId) },
        );
      }
    }
    const created = await callProjectOp(ctx, 'project.create', { ...siteParam, name }, callOpt);
    return { projectId: created.projectId, name: created.name, url: created.url };
  }
  const project = await resolveProject(ctx, input.project ?? '', site);
  await ctx.checkpoint('project', { projectId: project.projectId });
  const { projectId } = project;
  const named = { projectId, ...(project.name === undefined ? {} : { name: project.name }) };
  if (input.action === 'open') {
    const view = input.view ?? 'chat';
    const opened = await callProjectOp(
      ctx,
      'project.open',
      { ...siteParam, projectId, view },
      callOpt,
    );
    return {
      project: named,
      projectId: opened.projectId,
      url: opened.url,
      view: opened.view,
      name: opened.name,
    };
  }
  if (input.action === 'files') {
    if (ctx.ops.supports('project.open', callOpt)) {
      await callProjectOp(
        ctx,
        'project.open',
        { ...siteParam, projectId, view: 'sources' },
        callOpt,
      );
    }
    const { files } = await callProjectOp(
      ctx,
      'project.files',
      { ...siteParam, projectId },
      callOpt,
    );
    return { project: named, files };
  }
  if (input.action === 'upload') {
    if (input.upload === undefined) throw failure('bad-request', 'nothing to upload');
    return { project: named, ...(await uploadFile(ctx, site, projectId, input.upload)) };
  }
  const name = input.name ?? '';
  if (ctx.ops.supports('project.open', callOpt)) {
    await callProjectOp(ctx, 'project.open', { ...siteParam, projectId, view: 'sources' }, callOpt);
  }
  const removed = await callProjectOp(
    ctx,
    'project.remove',
    { ...siteParam, projectId, name },
    callOpt,
  );
  await rememberUpload(ctx.state, projectId, name, undefined);
  return { project: named, outcome: 'removed', name: removed.removed, files: removed.files };
}

export async function runProjectCommand(ctx: JobContext, input: ProjectInput): Promise<JobResult> {
  const site: ProjectSite = input.site ?? 'chatgpt';
  const opened = await openBridgeTab(
    ctx,
    site === 'chatgpt' ? { new: true } : { site, new: true },
    input.keepTab,
  );
  return inBridgeTab(ctx, opened.tabId, input.keepTab, async () => {
    if (!opened.ready.loggedIn) {
      throw failure('login-required', `${SITE_LABELS[site]} is not logged in`);
    }
    await ctx.checkpoint('opened', { tabId: opened.tabId, url: opened.url });
    const data = await act(ctx, input);
    return {
      data: {
        action: input.action,
        ...(site === 'chatgpt' ? {} : { site }),
        ...data,
      },
    };
  });
}

function fileLines(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.map(
    (file: ProjectFile) => `${file.name}${file.uploadedAt ? `  ${file.uploadedAt}` : ''}`,
  );
}

/** Human output: what changed on stdout, the rest as notes. */
export function presentProjectResult(job: FinishedJob): {
  readonly stdout: string;
  readonly notes: readonly string[];
} {
  const result = job.result ?? {};
  const lines = (list: readonly string[]): string =>
    list.length === 0 ? '' : `${list.join('\n')}\n`;
  switch (result.action) {
    case 'list': {
      const projects = (result.projects ?? []) as { projectId: string; name: string }[];
      return {
        stdout: lines(projects.map((project) => `${project.projectId}  ${project.name}`)),
        notes: projects.length === 0 ? ['no projects found'] : [],
      };
    }
    case 'create':
      return {
        stdout: `${String(result.projectId)}  ${String(result.name)}\n`,
        notes: [String(result.url)],
      };
    case 'open':
      return {
        stdout: `${String(result.projectId)}  ${String(result.url)}\n`,
        notes: [],
      };
    case 'files': {
      const files = fileLines(result.files);
      return {
        stdout: lines(files),
        notes: files.length === 0 ? ['the project has no files'] : [],
      };
    }
    case 'upload': {
      const name = String(result.name);
      const note =
        result.outcome === 'unchanged'
          ? `skipped ${name}: unchanged since this machine uploaded it`
          : result.outcome === 'replaced'
            ? `replaced ${name}: removed the old copy, then uploaded${result.replacedUnknown === true ? '; the old copy was not uploaded from this machine' : ''}`
            : `uploaded ${name}`;
      return { stdout: `${note}\n`, notes: [] };
    }
    default:
      return {
        stdout: `removed ${String(result.name)}\n`,
        notes: ['deletion takes effect immediately and cannot be undone'],
      };
  }
}
