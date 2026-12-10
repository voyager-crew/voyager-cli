/**
 * `voyager aistudio` end to end against a fake extension: a Lyria song saved
 * as an mp3 from a session AI Studio never saves, and an image run whose chat
 * gets its real id only after the reply.
 */
import {
  BRIDGE_PATHS,
  bridgePath,
  type JobSubmitResponse,
  type OpName,
} from '@voyager-crew/bridge-protocol';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';

import { prepareAiStudio } from '../../plugins/sites/aistudio';
import { sitesPlugin } from '../../plugins/sites/index';
import { parse, WAIT_OPTIONS } from '../../src/cli/args';
import type { JobDetail } from '../../src/jobs/jobStore';
import { readLastConversation } from '../../src/state/lastConversation';
import { aiStudioHandlers, IMAGE, PROMPT_ID, SONG } from '../helpers/aistudio';
import { ASK_HANDLERS, FakeExtension, pairFake } from '../helpers/fakeExtension';
import { defaultMultiSites } from '../helpers/multiSiteFake';
import { data, startTestServer, until, type TestServer } from '../helpers/server';

let t: TestServer | undefined;
let fake: FakeExtension | undefined;
afterEach(async () => {
  await fake?.stop();
  await t?.close();
  fake = undefined;
  t = undefined;
});

async function run(kind: 'music' | 'image', argv: string[]) {
  const server = await startTestServer();
  t = server;
  const ext = new FakeExtension(server.port, { ...ASK_HANDLERS });
  ext.handlers = { ...ASK_HANDLERS, ...aiStudioHandlers(() => ext, kind) };
  ext.sites = defaultMultiSites();
  ext.policy = { revision: 1, state: 'allowed' };
  fake = ext;
  await pairFake(ext, server.cli);
  ext.start();
  await until(async () => {
    const status = data<{ extension: { lastPollAt: number | null } }>(
      await server.cli('GET', BRIDGE_PATHS.status),
    );
    return status.extension.lastPollAt !== null;
  });
  const input = await prepareAiStudio(
    {
      cwd: '/',
      stagingDir: () => Promise.reject(new Error('no staging in this test')),
      note: () => {},
      lastConversation: async () => undefined,
    },
    parse(argv, { ...WAIT_OPTIONS, ...sitesPlugin.commands.aistudio.options }),
  );
  const submitted = await server.cli('POST', BRIDGE_PATHS.jobs, {
    plugin: 'sites',
    command: 'aistudio',
    input,
  });
  const jobId = data<JobSubmitResponse>(submitted).jobId;
  let job: JobDetail | undefined;
  await until(async () => {
    job = data<JobDetail>(await server.cli('GET', bridgePath.job(jobId)));
    return ['succeeded', 'failed', 'cancelled', 'needs-user', 'detached'].includes(job.status);
  }, 8_000);
  if (job === undefined) throw new Error('unreachable');
  const params = (op: OpName) => ext.tasks.find((task) => task.op === op)?.params;
  return { server, ext, job, params, result: job.result as Record<string, unknown> };
}

describe('voyager aistudio', () => {
  it('makes a Lyria song and saves it as an mp3, never offering the session to --continue', async () => {
    const { server, ext, job, params, result } = await run('music', [
      'upbeat',
      'lo-fi',
      '--model',
      'lyria-3.5',
    ]);
    expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
    expect(ext.tasks.map((task) => task.op)).toEqual<OpName[]>([
      'conversation.open',
      'model.select',
      'composer.send',
      'turns.waitReply',
      'turns.read',
      'files.download',
      'conversation.close',
    ]);
    expect(params('conversation.open')).toEqual({
      site: 'aistudio',
      new: true,
      model: 'lyria-3.5',
    });
    expect(params('model.select')).toEqual({
      target: { mode: 'chat', model: 'lyria-3.5' },
      capturePrevious: true,
    });
    expect(params('files.download')).toMatchObject({
      conversationId: 'aistudio-music',
      candidate: { kind: 'media', controlRef: 'as:media:0' },
    });
    expect(result).toMatchObject({ site: 'aistudio', ephemeral: true, failedFiles: [] });
    const files = result.files as { path: string; name: string }[];
    expect(files.map((file) => file.name)).toEqual(['Upbeat Lo-Fi Hip Hop Beat.mp3']);
    expect(files[0].path.endsWith('.mp3')).toBe(true);
    expect(await readFile(files[0].path)).toEqual(SONG);
    expect(await readLastConversation(server.paths, 'aistudio')).toBeUndefined();
  });

  it('sets image settings, switches Search off, and reports the chat AI Studio saved', async () => {
    const { server, job, params, result } = await run('image', [
      '--prompt',
      'a red fox',
      '--model',
      'gemini-nano-banana-3',
      '--aspect',
      '1:1',
      '--resolution',
      '1K',
      '--format',
      'images-only',
      '--no-search',
    ]);
    expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
    expect(params('conversation.open')).toEqual({
      site: 'aistudio',
      new: true,
      model: 'gemini-nano-banana-3',
    });
    expect(params('model.select')).toEqual({
      target: { mode: 'chat', model: 'gemini-nano-banana-3' },
      options: { aspectRatio: '1:1', resolution: '1K', outputFormat: 'images-only' },
      capturePrevious: true,
    });
    expect(params('tools.select')).toEqual({ tools: [], exclusive: true });
    // The send's placeholder id holds until the reply; then the saved chat's id is used.
    expect(params('turns.waitReply')).toMatchObject({ conversationId: 'aistudio-new-chat' });
    expect(params('turns.read')).toMatchObject({ conversationId: PROMPT_ID });
    expect(result).toMatchObject({
      conversationId: PROMPT_ID,
      conversationUrl: `https://aistudio.google.com/prompts/${PROMPT_ID}`,
    });
    expect(result.ephemeral).toBeUndefined();
    const files = result.files as { path: string }[];
    expect(files[0].path.endsWith('.jpg')).toBe(true);
    expect(await readFile(files[0].path)).toEqual(IMAGE);
    expect(job.checkpoints.saved).toMatchObject({ conversationId: PROMPT_ID });
    expect(await readLastConversation(server.paths, 'aistudio')).toMatchObject({
      conversationId: PROMPT_ID,
    });
  });
});
