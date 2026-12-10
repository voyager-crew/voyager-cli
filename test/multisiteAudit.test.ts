/**
 * Regression tests for the 5 cross-layer audit fixes:
 * 1. Per-action requiredOps on project/notebook + guard project.files during upload
 * 2. Never call project.list before conversation.open in ask + project.create on fresh Flow/NotebookLM
 * 3. ChatGPT policy gate & auto-refresh when Google AI sites are enabled
 * 4. model: 'current' default on Flow/FlowMusic when --model is omitted
 * 5. SITE_HOSTS aligned with extension catalogHost
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  OP_NAMES,
  type CatalogRefreshResult,
  type JobSubmitResponse,
  type StatusResponse,
} from '@voyager-crew/bridge-protocol';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AskInput } from '../plugins/ask/index';
import { notebookPlugin } from '../plugins/notebook/index';
import { projectPlugin } from '../plugins/project/index';
import { sitesPlugin } from '../plugins/sites/index';
import { parse, WAIT_OPTIONS } from '../src/cli/args';
import { submitWithFreshPolicy } from '../src/cli/policyRefresh';
import { ServeClient } from '../src/client/serveClient';
import type { JobDetail } from '../src/jobs/jobStore';
import type { ForegroundContext } from '../src/plugins/api';
import { SITE_HOSTS } from '../src/server/extensionState';
import { FakeExtension, pairFake } from './helpers/fakeExtension';
import { createMultiSiteHandlers, defaultMultiSites } from './helpers/multiSiteFake';
import { data, startTestServer, until, type TestServer } from './helpers/server';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';
const ALL_OPS = OP_NAMES.map((name) => ({ name, v: 1 }));

let t: TestServer | undefined;
let fake: FakeExtension | undefined;
let tmpDir: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await fake?.stop();
  await t?.close();
  if (tmpDir !== undefined) await rm(tmpDir, { recursive: true, force: true });
  fake = undefined;
  t = undefined;
  tmpDir = undefined;
});

function fg(stagingRoot?: string): ForegroundContext {
  return {
    cwd: '/',
    stagingDir: async () => {
      if (!stagingRoot) throw new Error('no staging');
      return stagingRoot;
    },
    note: () => {},
    lastConversation: async () => undefined,
  };
}

function prepareSite(
  command: keyof typeof sitesPlugin.commands,
  argv: string[],
): Promise<AskInput> {
  const def = sitesPlugin.commands[command];
  return def.prepare(fg(), parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

async function submitAndFinish(
  server: TestServer,
  plugin: string,
  command: string,
  input: unknown,
): Promise<JobDetail> {
  const res = await server.cli('POST', BRIDGE_PATHS.jobs, { plugin, command, input });
  const { jobId } = data<JobSubmitResponse>(res);
  let job: JobDetail | undefined;
  await until(async () => {
    job = data<JobDetail>(await server.cli('GET', bridgePath.job(jobId)));
    return ['succeeded', 'failed', 'cancelled', 'needs-user', 'detached'].includes(job.status);
  }, 8_000);
  if (!job) throw new Error('job did not finish');
  return job;
}

describe('audit fixes', () => {
  it('1. gates project/notebook per-action and skips project.files during upload when unsupported', async () => {
    t = await startTestServer();
    const { handlers } = createMultiSiteHandlers();
    fake = new FakeExtension(t.port, handlers);
    // NotebookLM only advertises subset ops: NO project.files, NO project.remove
    fake.sites = {
      ...defaultMultiSites(),
      notebooklm: {
        enabled: true,
        policy: { revision: 1, state: 'allowed' },
        ops: [
          { name: 'conversation.open', v: 1 },
          { name: 'conversation.close', v: 1 },
          { name: 'project.list', v: 1 },
          { name: 'project.open', v: 1 },
          { name: 'project.upload', v: 1 },
        ],
      },
    };
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const s = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
      return s.extension.sites?.notebooklm !== undefined;
    });

    const nbDef = notebookPlugin.commands.notebook;
    const listInput = await nbDef.prepare(
      fg(),
      parse(['list'], { ...WAIT_OPTIONS, ...nbDef.options }),
    );
    const listJob = await submitAndFinish(t, 'notebook', 'notebook', listInput);
    expect(listJob.status).toBe('succeeded');

    tmpDir = await mkdtemp(join(tmpdir(), 'voyager-audit-'));
    const sourceFile = join(tmpDir, 'paper.txt');
    const stagingDir = join(t.paths.staging, 's-audit-1');
    await mkdir(stagingDir, { recursive: true });
    await writeFile(sourceFile, 'hello notebooklm');
    const projDef = projectPlugin.commands.project;
    const uploadInput = await projDef.prepare(
      fg(stagingDir),
      parse(['upload', UUID, sourceFile, '--site', 'notebooklm'], {
        ...WAIT_OPTIONS,
        ...projDef.options,
      }),
    );
    const uploadJob = await submitAndFinish(t, 'project', 'project', uploadInput);
    expect(uploadJob.status).toBe('succeeded');
    expect(uploadJob.result).toMatchObject({ action: 'upload', outcome: 'uploaded' });
    expect(fake.tasks.map((task) => task.op)).not.toContain('project.files');
    expect(fake.tasks.map((task) => task.op)).toContain('project.upload');
  });

  it('2. opens tab before project.list for named notebooks and runs project.create on fresh Flow/NotebookLM', async () => {
    t = await startTestServer();
    const { handlers } = createMultiSiteHandlers();
    fake = new FakeExtension(t.port, handlers);
    fake.sites = defaultMultiSites();
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const s = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
      return s.extension.sites !== undefined;
    });

    // Named notebook: conversation.open MUST precede project.list and project.open
    const namedJob = await submitAndFinish(
      t,
      'sites',
      'notebooklm',
      await prepareSite('notebooklm', ['--notebook', 'Paper Notes', 'Summarize']),
    );
    expect(namedJob.status).toBe('succeeded');
    expect(fake.tasks.map((task) => task.op)).toEqual([
      'conversation.open',
      'project.list',
      'project.open',
      'composer.send',
      'turns.waitReply',
      'turns.read',
      'conversation.close',
    ]);

    // Direct UUID: passes projectId directly in conversation.open without project.list/project.create
    fake.tasks.length = 0;
    const uuidJob = await submitAndFinish(
      t,
      'sites',
      'notebooklm',
      await prepareSite('notebooklm', ['--notebook', UUID, 'Summarize direct']),
    );
    expect(uuidJob.status).toBe('succeeded');
    expect(fake.tasks[0]?.params).toEqual({ site: 'notebooklm', new: true, projectId: UUID });
    expect(fake.tasks.map((task) => task.op)).not.toContain('project.list');
    expect(fake.tasks.map((task) => task.op)).not.toContain('project.create');

    // Fresh Flow ask without workspace (conversationId === null) -> calls project.create
    fake.tasks.length = 0;
    const freshFlow = await submitAndFinish(
      t,
      'sites',
      'flow',
      await prepareSite('flow', ['--media', 'image', 'Geometric logo']),
    );
    expect(freshFlow.status).toBe('succeeded');
    expect(fake.tasks.map((task) => task.op)).toEqual([
      'conversation.open',
      'project.create',
      'model.select',
      'composer.send',
      'turns.waitReply',
      'turns.read',
      'files.download',
      'conversation.close',
    ]);
  });

  it('3. enforces ChatGPT policy-stale and refreshes chatgpt.com even when Gemini is allowed', async () => {
    t = await startTestServer();
    const { handlers } = createMultiSiteHandlers();
    let chatgptStale = true;
    fake = new FakeExtension(t.port, {
      ...handlers,
      'catalog.refresh': (params): CatalogRefreshResult => {
        const host = (params as { host?: string }).host ?? 'chatgpt.com';
        if (host === 'chatgpt.com') {
          chatgptStale = false;
          fake!.sites = defaultMultiSites();
        }
        return { host, status: 'updated', revision: 2, extensionVersion: '2.4.0' };
      },
    });
    fake.policy = { revision: 1, state: 'allowed' };
    fake.ops = ALL_OPS;
    fake.sites = {
      ...defaultMultiSites(),
      chatgpt: { enabled: true, policy: { revision: 0, state: 'stale' }, ops: [] },
      gemini: { enabled: true, policy: { revision: 1, state: 'allowed' }, ops: ALL_OPS },
    };
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const s = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
      return s.extension.sites?.chatgpt?.policy.state === 'stale';
    });

    // Gemini succeeds immediately while ChatGPT is stale
    const geminiJob = await submitAndFinish(
      t,
      'sites',
      'gemini',
      await prepareSite('gemini', ['Hi Gemini']),
    );
    expect(geminiJob.status).toBe('succeeded');

    // Raw ChatGPT job submit fails with policy-stale
    const staleRes = await t.cli('POST', BRIDGE_PATHS.jobs, {
      plugin: 'ask',
      command: 'ask',
      input: { prompt: 'Hi ChatGPT', keepTab: false },
    });
    expect(staleRes.status).toBe(412);
    expect((staleRes.json as { error: { code: string } }).error.code).toBe('policy-stale');

    // submitWithFreshPolicy refreshes chatgpt.com and retries successfully
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const client = new ServeClient(t.port, t.cliToken);
    const { jobId } = await submitWithFreshPolicy(client, () =>
      client.request<JobSubmitResponse>('POST', BRIDGE_PATHS.jobs, {
        plugin: 'ask',
        command: 'ask',
        input: { prompt: 'Hi ChatGPT', keepTab: false },
      }),
    );
    expect(jobId).toBeTruthy();
    expect(chatgptStale).toBe(false);
    expect(fake.tasks.some((task) => task.op === 'catalog.refresh')).toBe(true);
  });

  it('4. sends model: "current" on Flow/FlowMusic when --model is omitted with media/thinking flags', async () => {
    t = await startTestServer();
    const { handlers } = createMultiSiteHandlers();
    fake = new FakeExtension(t.port, handlers);
    fake.sites = defaultMultiSites();
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const s = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
      return s.extension.sites !== undefined;
    });

    const flowJob = await submitAndFinish(
      t,
      'sites',
      'flow',
      await prepareSite('flow', ['--media', 'image', '--aspect', '1:1', 'Minimalist cube']),
    );
    expect(flowJob.status).toBe('succeeded');
    const select = fake.tasks.find((task) => task.op === 'model.select');
    expect(select?.params).toEqual({
      target: { mode: 'chat', model: 'current' },
      options: { mediaMode: 'image', aspectRatio: '1:1', agentMode: false },
      capturePrevious: true,
    });
  });

  it('5. aligns SITE_HOSTS with extension catalogHost', () => {
    expect(SITE_HOSTS).toEqual({
      chatgpt: 'chatgpt.com',
      gemini: 'gemini.google.com',
      flow: 'flow.google.com',
      flowmusic: 'www.flowmusic.app',
      notebooklm: 'notebook.google.com',
      aistudio: 'aistudio.google.com',
    });
  });
});
