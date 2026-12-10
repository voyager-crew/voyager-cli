/**
 * Multi-site Google AI unit and in-process integration tests:
 * URL parsing, per-site policy & capability gating, tools.select, Gemini
 * options & thoughts, Flow media options & downloads, FlowMusic, NotebookLM,
 * and per-site `--continue`.
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  type CatalogRefreshResult,
  type JobSubmitResponse,
  type StatusResponse,
} from '@voyager-crew/bridge-protocol';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { askPlugin, type AskInput } from '../plugins/ask/index';
import { notebookPlugin } from '../plugins/notebook/index';
import { projectPlugin } from '../plugins/project/index';
import { readPlugin } from '../plugins/read/index';
import { externalContentNotice, presentResponse } from '../plugins/shared/response';
import { sitesPlugin } from '../plugins/sites/index';
import { parse, WAIT_OPTIONS } from '../src/cli/args';
import { statusSiteLines } from '../src/cli/commands/info';
import { submitWithFreshPolicy } from '../src/cli/policyRefresh';
import { ServeClient } from '../src/client/serveClient';
import type { JobDetail } from '../src/jobs/jobStore';
import { defaultOpTimeout } from '../src/jobs/opsClient';
import { takesPageTurn } from '../src/jobs/pageTurns';
import type { ForegroundContext } from '../src/plugins/api';
import { readLastConversation, recordLastConversation } from '../src/state/lastConversation';
import { parseSiteConversationRef } from '../src/util/conversationRef';
import { BridgeFailure } from '../src/util/errors';
import { FakeExtension, pairFake } from './helpers/fakeExtension';
import { createMultiSiteHandlers, defaultMultiSites } from './helpers/multiSiteFake';
import { data, errorCode, startTestServer, until, type TestServer } from './helpers/server';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';
const FLOW_UUID = '11111111-2222-4333-8444-555555555555';

let t: TestServer | undefined;
let fake: FakeExtension | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await fake?.stop();
  await t?.close();
  fake = undefined;
  t = undefined;
});

function fg(overrides: Partial<ForegroundContext> = {}): ForegroundContext {
  return {
    cwd: '/',
    stagingDir: () => Promise.reject(new Error('no staging in this test')),
    note: () => {},
    lastConversation: async () => undefined,
    ...overrides,
  };
}

function prepareAsk(argv: string[], context = fg()): Promise<AskInput> {
  const def = askPlugin.commands.ask;
  return def.prepare(context, parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

function prepareSite(
  command: keyof typeof sitesPlugin.commands,
  argv: string[],
  context = fg(),
): Promise<AskInput> {
  const def = sitesPlugin.commands[command];
  return def.prepare(context, parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

function prepareRead(argv: string[], context = fg()) {
  const def = readPlugin.commands.read;
  return def.prepare(context, parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

async function setupMultiSite() {
  t = await startTestServer();
  const { handlers } = createMultiSiteHandlers();
  fake = new FakeExtension(t.port, handlers);
  fake.sites = defaultMultiSites();
  await pairFake(fake, t.cli);
  fake.start();
  await until(async () => {
    const status = data<StatusResponse>(await t!.cli('GET', BRIDGE_PATHS.status));
    return status.extension.sites !== undefined;
  });
  return { t, fake };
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

describe('multi-site conversationRef parsing', () => {
  it('parses all 5 sites URLs and bare ids accurately', () => {
    expect(parseSiteConversationRef(`https://chatgpt.com/c/${UUID}`)).toMatchObject({
      site: 'chatgpt',
      conversationId: UUID,
    });
    expect(parseSiteConversationRef('https://gemini.google.com/app/abc_123')).toMatchObject({
      site: 'gemini',
      conversationId: 'abc_123',
    });
    expect(parseSiteConversationRef('https://gemini.google.com/gem/coding-gem')).toEqual({
      site: 'gemini',
      gemId: 'coding-gem',
      url: 'https://gemini.google.com/gem/coding-gem',
    });
    expect(parseSiteConversationRef('https://gemini.google.com/gem/coding-gem/conv-9')).toEqual({
      site: 'gemini',
      gemId: 'coding-gem',
      conversationId: 'conv-9',
      url: 'https://gemini.google.com/gem/coding-gem/conv-9',
    });
    expect(parseSiteConversationRef(`https://gemini.google.com/notebook/${UUID}`)).toMatchObject({
      site: 'gemini',
      notebookId: UUID,
      projectId: UUID,
    });
    expect(parseSiteConversationRef(`https://flow.google.com/project/${UUID}`)).toMatchObject({
      site: 'flow',
      projectId: UUID,
      conversationId: UUID,
    });
    expect(parseSiteConversationRef('https://flowmusic.app/track-42')).toMatchObject({
      site: 'flowmusic',
      conversationId: 'track-42',
    });
    expect(parseSiteConversationRef('https://www.flowmusic.app/track/song-99')).toMatchObject({
      site: 'flowmusic',
      conversationId: 'song-99',
    });
    expect(parseSiteConversationRef('https://www.flowmusic.app/session/sess_123?t=true')).toEqual({
      site: 'flowmusic',
      conversationId: 'sess_123',
      url: 'https://www.flowmusic.app/session/sess_123?t=true',
    });
    expect(parseSiteConversationRef('https://flowmusic.app/session/sess-456/')).toEqual({
      site: 'flowmusic',
      conversationId: 'sess-456',
      url: 'https://flowmusic.app/session/sess-456/',
    });
    expect(
      parseSiteConversationRef('https://flowmusic.app/session/sess-789/?t=true&view=grid'),
    ).toEqual({
      site: 'flowmusic',
      conversationId: 'sess-789',
      url: 'https://flowmusic.app/session/sess-789/?t=true&view=grid',
    });
    expect(parseSiteConversationRef('https://gemini.google.com/app/abc_123/?hl=en')).toMatchObject({
      site: 'gemini',
      conversationId: 'abc_123',
    });
    expect(parseSiteConversationRef(`https://flow.google.com/project/${UUID}/`)).toMatchObject({
      site: 'flow',
      projectId: UUID,
      conversationId: UUID,
    });
    expect(
      parseSiteConversationRef(`https://notebooklm.google.com/notebook/${UUID}`),
    ).toMatchObject({
      site: 'notebooklm',
      notebookId: UUID,
      projectId: UUID,
      conversationId: UUID,
    });
    expect(parseSiteConversationRef(`https://notebook.google.com/notebook/${UUID}`)).toMatchObject({
      site: 'notebooklm',
      notebookId: UUID,
      conversationId: UUID,
    });
    expect(parseSiteConversationRef('conv-1', 'gemini')).toEqual({
      site: 'gemini',
      conversationId: 'conv-1',
    });
  });

  it('rejects mismatched sites and unsafe paths', () => {
    expect(() => parseSiteConversationRef('https://gemini.google.com/app/abc', 'chatgpt')).toThrow(
      BridgeFailure,
    );
    expect(() => parseSiteConversationRef('https://flowmusic.app/..%2Fevil')).toThrow(
      BridgeFailure,
    );
    expect(() => parseSiteConversationRef('https://www.flowmusic.app/session/..%2Fevil')).toThrow(
      BridgeFailure,
    );
    expect(() => parseSiteConversationRef('https://www.flowmusic.app/session/')).toThrow(
      BridgeFailure,
    );
    expect(() => parseSiteConversationRef('https://flowmusic.app/session')).toThrow(BridgeFailure);
  });
});

describe('site commands prepare', () => {
  it('reads each site command into an input for its site', async () => {
    expect(
      await prepareSite('gemini', ['--chat', 'https://gemini.google.com/app/g-1', 'hi']),
    ).toMatchObject({ site: 'gemini', conversationId: 'g-1' });

    expect(
      await prepareSite('gemini', [
        '--tool',
        'search',
        '--tool',
        'canvas',
        '--thinking',
        'high',
        '--temp',
        'hi',
      ]),
    ).toMatchObject({
      site: 'gemini',
      tools: ['search', 'canvas'],
      thinking: 'high',
      tempChat: true,
    });

    expect(
      await prepareSite('flow', [
        '--media',
        'video',
        '--video-type',
        'frames',
        '--aspect',
        '16:9',
        '--duration',
        '8s',
        '--count',
        '2',
        '--agent',
        'sunrise',
      ]),
    ).toMatchObject({
      site: 'flow',
      modelOptions: {
        mediaMode: 'video',
        videoType: 'frames',
        aspectRatio: '16:9',
        duration: '8s',
        count: 2,
        agentMode: true,
      },
    });

    expect(
      await prepareSite('notebooklm', ['--notebook', 'Paper Notes', 'summarize']),
    ).toMatchObject({ site: 'notebooklm', notebook: 'Paper Notes' });

    expect(
      await prepareSite('gemini', ['--notebook', 'Gemini Notebook', 'summarize']),
    ).toMatchObject({ site: 'gemini', notebook: 'Gemini Notebook' });

    expect(await prepareSite('flowmusic', ['synthwave'])).toMatchObject({ site: 'flowmusic' });
  });

  it('keeps ask on ChatGPT and points Google links at their command', async () => {
    const chatgptInput = await prepareAsk(['hello']);
    expect(chatgptInput.site).toBeUndefined();
    expect(chatgptInput.model).toBe('pro');

    for (const argv of [
      ['--site', 'gemini', 'hi'],
      ['--tool', 'canvas', 'hi'],
      ['--notebook', 'nb', 'hi'],
    ]) {
      expect(() => prepareAsk(argv)).toThrow(expect.objectContaining({ code: 'bad-request' }));
    }
    await expect(prepareAsk(['--chat', 'https://gemini.google.com/app/g-1', 'hi'])).rejects.toThrow(
      /voyager gemini --chat/,
    );
  });

  it('marks tools.select as interactive page turn with 30s timeout', () => {
    expect(takesPageTurn('tools.select')).toBe(true);
    expect(defaultOpTimeout('tools.select', {})).toBe(30_000);
  });
});

describe('multi-site server gating, status, and policy refresh', () => {
  it('stores sites on StatusResponse and formats per-site status lines', async () => {
    const { t } = await setupMultiSite();
    const status = data<StatusResponse>(await t.cli('GET', BRIDGE_PATHS.status));
    expect(status.extension.sites?.gemini?.enabled).toBe(true);
    const lines = statusSiteLines(status);
    expect(lines.some((l) => l.startsWith('site gemini: enabled'))).toBe(true);
    expect(lines.some((l) => l.startsWith('site flowmusic: enabled'))).toBe(true);
  });

  it('rejects disabled site with bridge-disabled and refreshes per-site stale policy', async () => {
    const { t, fake } = await setupMultiSite();
    await fake.stop();
    fake.sites = {
      ...defaultMultiSites(),
      flow: { enabled: false, policy: { revision: 1, state: 'allowed' }, ops: [] },
      gemini: {
        enabled: true,
        policy: { revision: 0, state: 'stale' },
        ops: [{ name: 'catalog.refresh', v: 1 }],
      },
    };
    fake.handlers['catalog.refresh'] = (params): CatalogRefreshResult => {
      const host = (params as { host?: string }).host ?? 'chatgpt.com';
      fake.sites = defaultMultiSites();
      return { host, status: 'updated', revision: 3, extensionVersion: '2.4.0' };
    };
    fake.start();
    await until(async () => {
      const s = data<StatusResponse>(await t.cli('GET', BRIDGE_PATHS.status));
      return s.extension.sites?.flow?.enabled === false;
    });

    const disabled = await t.cli('POST', BRIDGE_PATHS.jobs, {
      plugin: 'sites',
      command: 'flow',
      input: { site: 'flow', prompt: 'render', keepTab: false },
    });
    expect(errorCode(disabled)).toBe('bridge-disabled');

    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const client = new ServeClient(t.port, t.cliToken);
    const { jobId } = await submitWithFreshPolicy(
      client,
      () =>
        client.request<JobSubmitResponse>('POST', BRIDGE_PATHS.jobs, {
          plugin: 'sites',
          command: 'gemini',
          input: { site: 'gemini', prompt: 'hi', keepTab: false },
        }),
      'gemini',
    );
    expect(jobId).toBeTruthy();
    const refreshTask = fake.tasks.find((task) => task.op === 'catalog.refresh');
    expect(refreshTask?.params).toEqual({ host: 'gemini.google.com' });
  });
});

describe('multi-site jobs across all 5 sites', () => {
  it('runs Gemini ask with tools, thinking, mode, autoConfirmResearch, and thoughts.md', async () => {
    const { t, fake } = await setupMultiSite();
    const input = await prepareSite('gemini', [
      '--model',
      '4-hydrogen',
      '--thinking',
      'high',
      '--tool',
      'search',
      '--tool',
      'canvas',
      '--mode',
      'task',
      '--gem',
      'https://gemini.google.com/gem/gem_1',
      '--auto-confirm-research',
      'Design a parser',
    ]);
    const job = await submitAndFinish(t, 'sites', 'gemini', input);

    expect(job.status).toBe('succeeded');
    expect(job.result?.site).toBe('gemini');
    expect(job.result?.mode).toEqual({
      requested: 'task',
      observed: 'task',
    });
    expect((job.result?.response as { notice?: string } | undefined)?.notice).toBe(
      externalContentNotice('gemini'),
    );
    expect(presentResponse(job).notes).toContain(externalContentNotice('gemini'));
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
    expect(await readFile(String(job.result?.thoughtsPath), 'utf8')).toBe(
      'Step 1: analyze\nStep 2: synthesize',
    );
    expect(fake.tasks.map((task) => task.op)).toEqual([
      'conversation.open',
      'conversation.ready',
      'model.select',
      'tools.select',
      'composer.send',
      'turns.waitReply',
      'turns.read',
      'conversation.close',
    ]);
    expect(fake.tasks[0]?.params).toEqual({
      site: 'gemini',
      new: true,
      gemId: 'gem_1',
    });
    expect(fake.tasks[1]?.params).toEqual({ ensureMode: 'task' });
    expect(fake.tasks[2]?.params).toEqual({
      target: { mode: 'task', model: '4-hydrogen', thinking: 'high' },
      capturePrevious: true,
    });
    expect(fake.tasks[3]?.params).toEqual({ tools: ['search', 'canvas'] });
    expect(fake.tasks[5]?.params).toMatchObject({ autoConfirmResearch: true });
    expect(fake.protocolErrors).toEqual([]);
  });

  it('runs Flow and FlowMusic asks and downloads media files', async () => {
    const { t, fake } = await setupMultiSite();
    const flowInput = await prepareSite('flow', [
      '--model',
      'veo-3.1-lite',
      '--media',
      'video',
      '--video-type',
      'frames',
      '--aspect',
      '16:9',
      '--duration',
      '8s',
      '--count',
      '2',
      '--agent',
      '--project',
      'Flow Project',
      'Mountains at dawn',
    ]);
    const flowJob = await submitAndFinish(t, 'sites', 'flow', flowInput);
    expect(flowJob.status).toBe('succeeded');
    expect(flowJob.result?.site).toBe('flow');
    expect((flowJob.result?.response as { notice?: string } | undefined)?.notice).toBe(
      externalContentNotice('flow'),
    );
    expect(presentResponse(flowJob).notes).toContain(externalContentNotice('flow'));
    expect(flowJob.result?.files).toHaveLength(1);
    expect((flowJob.result?.files as { name: string }[] | undefined)?.[0]?.name).toBe('render.mp4');

    const musicInput = await prepareSite('flowmusic', ['118 BPM synthwave']);
    const musicJob = await submitAndFinish(t, 'sites', 'flowmusic', musicInput);
    expect(musicJob.status).toBe('succeeded');
    expect(musicJob.result?.site).toBe('flowmusic');
    expect((musicJob.result?.response as { notice?: string } | undefined)?.notice).toBe(
      externalContentNotice('flowmusic'),
    );
    expect(presentResponse(musicJob).notes).toContain(externalContentNotice('flowmusic'));
    expect((musicJob.result?.files as { name: string }[] | undefined)?.[0]?.name).toBe('track.mp3');
    expect(fake.protocolErrors).toEqual([]);
  });

  it('runs NotebookLM notebook list/create/ask and project --site', async () => {
    const { t, fake } = await setupMultiSite();
    const listDef = notebookPlugin.commands.notebook;
    const listInput = await listDef.prepare(
      fg(),
      parse(['list'], { ...WAIT_OPTIONS, ...listDef.options }),
    );
    const listJob = await submitAndFinish(t, 'notebook', 'notebook', listInput);
    expect(listJob.status).toBe('succeeded');
    expect(listJob.result?.projects).toEqual([{ projectId: UUID, name: 'Paper Notes' }]);

    const askInput = await prepareSite('notebooklm', ['--notebook', 'Paper Notes', 'Summarize']);
    const askJob = await submitAndFinish(t, 'sites', 'notebooklm', askInput);
    expect(askJob.status).toBe('succeeded');
    expect(askJob.result?.site).toBe('notebooklm');
    expect((askJob.result?.response as { notice?: string } | undefined)?.notice).toBe(
      externalContentNotice('notebooklm'),
    );
    expect(
      fake.tasks.some(
        (task) =>
          task.op === 'project.open' && (task.params as { projectId?: string }).projectId === UUID,
      ),
    ).toBe(true);

    const projDef = projectPlugin.commands.project;
    const openProj = await projDef.prepare(
      fg(),
      parse(['open', 'Flow Project', '--site', 'flow'], { ...WAIT_OPTIONS, ...projDef.options }),
    );
    const projJob = await submitAndFinish(t, 'project', 'project', openProj);
    expect(projJob.status).toBe('succeeded');
    expect(projJob.result?.projectId).toBe(FLOW_UUID);
  });

  it('isolates --continue per site and reads non-chatgpt URLs with thoughts', async () => {
    const { t } = await setupMultiSite();
    await recordLastConversation(t.paths, {
      conversationId: UUID,
      url: `https://chatgpt.com/c/${UUID}`,
      jobId: 'j-cgpt',
      command: 'ask',
      at: 1,
    });
    await submitAndFinish(t, 'sites', 'gemini', await prepareSite('gemini', ['First Gemini turn']));
    expect(await readLastConversation(t.paths, 'chatgpt')).toMatchObject({ conversationId: UUID });
    expect(await readLastConversation(t.paths, 'gemini')).toMatchObject({
      conversationId: 'gemini-conv-1',
    });

    const readInput = await prepareRead([
      'https://gemini.google.com/app/gemini-conv-1',
      '--include-thoughts',
    ]);
    const readJob = await submitAndFinish(t, 'read', 'read', readInput);
    expect(readJob.status).toBe('succeeded');
    expect(readJob.result?.site).toBe('gemini');
    expect((readJob.result?.response as { notice?: string } | undefined)?.notice).toBe(
      externalContentNotice('gemini'),
    );
    expect(readJob.result?.thoughtsPath).toBeTruthy();
  });
});
