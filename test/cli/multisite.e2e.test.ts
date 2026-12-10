/**
 * End-to-end CLI tests against the built `dist/cli.mjs` binary and a real
 * detached `voyager serve` for multi-site Google AI commands.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isAlive } from '../../src/state/singleInstance';
import { FakeExtension } from '../helpers/fakeExtension';
import { createMultiSiteHandlers, defaultMultiSites } from '../helpers/multiSiteFake';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const UUID = '01234567-89ab-cdef-0123-456789abcdef';

let work: string;
let home: string;
let cliPath: string;
let port: number;
let fake: FakeExtension;

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function voyager(args: string[], onStdout?: (chunk: string) => void): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, VOYAGER_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      onStdout?.(chunk.toString());
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function json(run: Run): Record<string, unknown> {
  try {
    return JSON.parse(run.stdout) as Record<string, unknown>;
  } catch {
    throw new Error(`stdout is not JSON (exit ${run.code}): ${run.stdout}\n${run.stderr}`);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(),
      );
    });
  });
}

beforeAll(async () => {
  work = await mkdtemp(join(tmpdir(), 'voyager-ms-e2e-'));
  home = join(work, 'home');
  execFileSync('bun', [join(ROOT, 'build.ts'), join(work, 'dist')], { cwd: ROOT, stdio: 'pipe' });
  cliPath = join(work, 'dist', 'cli.mjs');
  port = await freePort();
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.json'), JSON.stringify({ port }));

  const { handlers } = createMultiSiteHandlers();
  fake = new FakeExtension(port, handlers);
  fake.sites = defaultMultiSites();
  fake.account = {
    planType: 'prolite',
    planDisplayName: 'Pro',
    subscriptionPlan: 'chatgptprolite',
    billingPeriod: 'monthly',
    renewsAt: '2026-11-09T10:00:00Z',
    observedAt: 1_792_000_000_000,
  };

  let codeSeen: (code: string) => void = () => {};
  const codePromise = new Promise<string>((resolve) => {
    codeSeen = resolve;
  });
  const pairing = voyager(['pair', '--json'], (chunk) => {
    const first = chunk.split('\n')[0];
    if (first.includes('"code"')) codeSeen((JSON.parse(first) as { code: string }).code);
  });
  const code = await codePromise;
  await fake.hello();
  await fake.pair(code);
  const paired = await pairing;
  expect(paired.code).toBe(0);
  fake.start();
}, 60_000);

afterAll(async () => {
  await fake?.stop();
  await voyager(['serve', '--stop']).catch(() => undefined);
  try {
    const { pid } = JSON.parse(await readFile(join(home, 'serve.json'), 'utf8')) as {
      pid: number;
    };
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  } catch {
    // serve already exited
  }
  await rm(work, { recursive: true, force: true });
}, 30_000);

describe('multi-site CLI e2e', () => {
  it('shows multi-site status and preserves per-site --continue isolation', async () => {
    const status = await voyager(['status']);
    expect(status.code, status.stderr).toBe(0);
    expect(status.stdout).toContain('site gemini: enabled');
    expect(status.stdout).toContain('site notebooklm: enabled');

    const statusJson = await voyager(['status', '--json']);
    expect(statusJson.code, statusJson.stderr).toBe(0);
    expect((json(statusJson).account as { tier?: string } | undefined)?.tier).toBe('pro-lite');

    const chatgptAsk = await voyager(['ask', 'ChatGPT prompt', '--json']);
    expect(chatgptAsk.code, chatgptAsk.stderr).toBe(0);
    const chatgptOut = json(chatgptAsk);
    expect(chatgptOut.conversationId).toBe('chatgpt-conv-1');
    expect((chatgptOut.account as { tier?: string } | undefined)?.tier).toBe('pro-lite');

    const geminiAsk = await voyager([
      'gemini',
      '--model',
      '4-hydrogen',
      '--tool',
      'search',
      'Gemini prompt',
      '--json',
    ]);
    expect(geminiAsk.code, geminiAsk.stderr).toBe(0);
    const geminiOut = json(geminiAsk);
    expect(geminiOut.site).toBe('gemini');
    expect(geminiOut.mode).toEqual({ requested: 'chat', observed: 'chat' });
    expect(geminiOut.conversationId).toBe('gemini-conv-1');
    expect('account' in geminiOut).toBe(false);
    expect('accountNote' in geminiOut).toBe(false);
    expect(await readFile(String(geminiOut.thoughtsPath), 'utf8')).toContain('Step 1');

    const chatgptCont = await voyager(['ask', '--continue', 'ChatGPT follow-up', '--json']);
    expect(chatgptCont.code, chatgptCont.stderr).toBe(0);
    const geminiCont = await voyager(['gemini', '--continue', 'Gemini follow-up', '--json']);
    expect(geminiCont.code, geminiCont.stderr).toBe(0);

    const opens = fake.tasks.filter((task) => task.op === 'conversation.open');
    expect(opens.at(-2)?.params).toEqual({ conversationId: 'chatgpt-conv-1' });
    expect(opens.at(-1)?.params).toEqual({ site: 'gemini', conversationId: 'gemini-conv-1' });
  }, 30_000);

  it('runs Flow media generation, NotebookLM upload, and multi-site read', async () => {
    const flow = await voyager([
      'flow',
      '--model',
      'veo-3.1-lite',
      '--media',
      'video',
      '--aspect',
      '16:9',
      'Ocean waves',
      '--json',
    ]);
    expect(flow.code, flow.stderr).toBe(0);
    const flowOut = json(flow);
    expect(flowOut.site).toBe('flow');
    expect('account' in flowOut).toBe(false);
    const files = flowOut.files as { name: string; path: string }[];
    expect(files[0]?.name).toBe('render.mp4');
    expect(await readFile(files[0].path, 'utf8')).toBe('bytes-of-render.mp4');

    const flowMusic = await voyager(['flowmusic', 'Warm lo-fi loop', '--json']);
    expect(flowMusic.code, flowMusic.stderr).toBe(0);
    const flowMusicOut = json(flowMusic);
    expect(flowMusicOut.site).toBe('flowmusic');
    expect('account' in flowMusicOut).toBe(false);

    const noteFile = join(work, 'notes.txt');
    await writeFile(noteFile, 'NotebookLM source content');
    const nbUpload = await voyager(['notebook', 'upload', 'Paper Notes', noteFile, '--json']);
    expect(nbUpload.code, nbUpload.stderr).toBe(0);
    const nbUploadOut = json(nbUpload);
    expect(nbUploadOut).toMatchObject({
      action: 'upload',
      site: 'notebooklm',
      outcome: 'uploaded',
    });
    expect('account' in nbUploadOut).toBe(false);

    const nbAsk = await voyager(['notebooklm', '--notebook', 'Paper Notes', 'Summarize', '--json']);
    expect(nbAsk.code, nbAsk.stderr).toBe(0);
    const nbAskOut = json(nbAsk);
    expect(nbAskOut.site).toBe('notebooklm');
    expect('account' in nbAskOut).toBe(false);

    const sourced = await voyager([
      'notebooklm',
      '--new-notebook',
      'Reading list',
      '--source',
      noteFile,
      'Summarize the source',
      '--json',
    ]);
    expect(sourced.code, sourced.stderr).toBe(0);
    const sourcedOps = fake.tasks.slice(-8).map((task) => task.op);
    const created = sourcedOps.indexOf('project.create');
    expect(sourcedOps.slice(created, created + 2)).toEqual(['project.create', 'project.upload']);
    expect(json(sourced).notebookId).toBe('22222222-3333-4444-8555-666666666666');

    const readNb = await voyager([
      'read',
      `https://notebooklm.google.com/notebook/${UUID}`,
      '--json',
    ]);
    expect(readNb.code, readNb.stderr).toBe(0);
    const readNbOut = json(readNb);
    expect(readNbOut.site).toBe('notebooklm');
    expect('account' in readNbOut).toBe(false);
    expect(fake.protocolErrors).toEqual([]);
  }, 30_000);

  it('runs Gemini --temp in chat mode without warnings, supports --mode task, and rejects --temp --mode task', async () => {
    const tempAsk = await voyager(['gemini', '--temp', 'Temp prompt']);
    expect(tempAsk.code, tempAsk.stderr).toBe(0);
    expect(tempAsk.stderr).not.toContain('warning:');

    const noWait = await voyager(['gemini', '--temp', '--no-wait', 'Async temp', '--json']);
    expect(noWait.code, noWait.stderr).toBe(0);
    const noWaitOut = json(noWait);
    expect('account' in noWaitOut).toBe(false);
    const { jobId } = noWaitOut as { jobId: string };

    const waited = await voyager(['job', 'wait', jobId]);
    expect(waited.code, waited.stderr).toBe(0);
    expect(waited.stderr).not.toContain('warning:');

    const shown = await voyager(['job', 'show', jobId]);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stderr).not.toContain('warning:');
    const shownOut = json(shown);
    expect('account' in shownOut).toBe(false);
    expect((shownOut.result as { mode?: unknown } | undefined)?.mode).toEqual({
      requested: 'chat',
      observed: 'chat',
    });

    const taskAsk = await voyager(['gemini', '--mode', 'task', 'Task prompt', '--json']);
    expect(taskAsk.code, taskAsk.stderr).toBe(0);
    const taskOut = json(taskAsk);
    expect(taskOut.mode).toEqual({ requested: 'task', observed: 'task' });
    expect('account' in taskOut).toBe(false);

    const invalidTempTask = await voyager([
      'gemini',
      '--temp',
      '--mode',
      'task',
      'Invalid temp task',
      '--json',
    ]);
    expect(invalidTempTask.code).toBe(3);
    expect(json(invalidTempTask)).toMatchObject({
      ok: false,
      error: {
        code: 'mode-unavailable',
        message: 'Gemini Temporary Chat does not support task mode.',
      },
    });
  }, 30_000);
});
