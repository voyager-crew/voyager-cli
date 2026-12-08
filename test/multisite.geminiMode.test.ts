/**
 * Unit and integration tests for Gemini default-to-Task mode reporting and
 * explicit fallback notices (JSON result, CLI notes, and fail-fast checks).
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  type JobSubmitResponse,
  type StatusResponse,
} from '@voyager-crew/bridge-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { askPlugin, type AskInput } from '../plugins/ask/index';
import { presentResponse } from '../plugins/shared/response';
import { parse, WAIT_OPTIONS } from '../src/cli/args';
import type { JobDetail } from '../src/jobs/jobStore';
import type { ForegroundContext } from '../src/plugins/api';
import { FakeExtension, pairFake } from './helpers/fakeExtension';
import { createMultiSiteHandlers, defaultMultiSites } from './helpers/multiSiteFake';
import { data, startTestServer, until, type TestServer } from './helpers/server';

let t: TestServer | undefined;
let fake: FakeExtension | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await fake?.stop();
  await t?.close();
  fake = undefined;
  t = undefined;
});

function fg(): ForegroundContext {
  return {
    cwd: '/',
    stagingDir: () => Promise.reject(new Error('no staging in this test')),
    note: () => {},
    lastConversation: async () => undefined,
  };
}

function prepareAsk(argv: string[]): Promise<AskInput> {
  const def = askPlugin.commands.ask;
  return def.prepare(fg(), parse(argv, { ...WAIT_OPTIONS, ...def.options }));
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

describe('Gemini default-to-Task mode reporting & fallback notices', () => {
  it('defaults new Gemini asks to task mode with no fallback warning when task succeeds', async () => {
    const { t, fake } = await setupMultiSite();
    const input = await prepareAsk([
      '--site',
      'gemini',
      '--model',
      '4-hydrogen',
      'Plan a refactor',
    ]);
    const job = await submitAndFinish(t, 'ask', 'ask', input);

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'task',
      observed: 'task',
      fallback: false,
    });
    const select = fake.tasks.find((task) => task.op === 'model.select');
    expect(select?.params).toMatchObject({
      target: { mode: 'task', model: '4-hydrogen' },
    });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('reports explicit fallback notice in JSON and CLI notes when Gemini defaults to task but gets task-switch-not-found', async () => {
    const { t, fake } = await setupMultiSite();
    const baseOpen = fake.handlers['conversation.open']!;
    fake.handlers['conversation.open'] = async (params, task, tools) => {
      const opened = (await baseOpen(params, task, tools)) as Record<string, unknown>;
      return {
        ...opened,
        ready: {
          ...(opened.ready as Record<string, unknown>),
          mode: 'chat',
          evidence: { taskModeUnavailableReason: 'task-switch-not-found' },
        },
      };
    };

    const job = await submitAndFinish(
      t,
      'ask',
      'ask',
      await prepareAsk(['--site', 'gemini', 'Plan a migration']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'task',
      observed: 'chat',
      fallback: true,
      reason: 'task-switch-not-found',
      notice:
        'Gemini defaults to task mode, but task mode was unavailable (task mode switcher not found on page); fell back to chat mode.',
    });
    expect(presentResponse(job).notes).toContain(
      'warning: Gemini defaults to task mode, but task mode was unavailable (task mode switcher not found on page); fell back to chat mode.',
    );
  });

  it('reports temporary-chat fallback notice when Gemini --temp is used without --mode', async () => {
    const { t } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'ask',
      'ask',
      await prepareAsk(['--site', 'gemini', '--temp', 'Quick private question']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'task',
      observed: 'chat',
      fallback: true,
      reason: 'temporary-chat',
      notice:
        'Gemini defaults to task mode, but task mode was unavailable (Temporary Chat does not support task mode); fell back to chat mode.',
    });
    expect(presentResponse(job).notes).toContain(
      'warning: Gemini defaults to task mode, but task mode was unavailable (Temporary Chat does not support task mode); fell back to chat mode.',
    );
  });

  it('fails fast with mode-unavailable when --mode task and --temp are combined on Gemini', async () => {
    await expect(
      prepareAsk(['--site', 'gemini', '--temp', '--mode', 'task', 'hi']),
    ).rejects.toMatchObject({
      code: 'mode-unavailable',
      message: 'Gemini Temporary Chat does not support task mode.',
    });

    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(t, 'ask', 'ask', {
      site: 'gemini',
      tempChat: true,
      mode: 'task',
      prompt: 'hi',
      keepTab: false,
    });
    expect(job.status).toBe('needs-user');
    expect(job.error).toMatchObject({
      code: 'mode-unavailable',
      message: 'Gemini Temporary Chat does not support task mode.',
    });
    expect(fake.tasks).toEqual([]);
  });

  it('records explicit --mode chat with no fallback warning after switching from task', async () => {
    const { t, fake } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'ask',
      'ask',
      await prepareAsk(['--site', 'gemini', '--mode', 'chat', 'Casual chat']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
      fallback: false,
    });
    expect(fake.tasks.map((task) => task.op)).toContain('conversation.ready');
    const readyTask = fake.tasks.find((task) => task.op === 'conversation.ready');
    expect(readyTask?.params).toEqual({ ensureMode: 'chat' });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('keeps existing Gemini conversation mode without emitting a fallback warning', async () => {
    const { t } = await setupMultiSite();
    const job = await submitAndFinish(
      t,
      'ask',
      'ask',
      await prepareAsk(['--chat', 'https://gemini.google.com/app/existing-1', 'Follow up']),
    );

    expect(job.status).toBe('succeeded');
    expect(job.result?.mode).toEqual({
      observed: 'chat',
      fallback: false,
    });
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });

  it('keeps ChatGPT output free of mode metadata', async () => {
    const { t } = await setupMultiSite();
    const job = await submitAndFinish(t, 'ask', 'ask', await prepareAsk(['Hello ChatGPT']));

    expect(job.status).toBe('succeeded');
    expect(job.result).not.toHaveProperty('mode');
    expect(presentResponse(job).notes.some((line) => line.startsWith('warning:'))).toBe(false);
  });
});
