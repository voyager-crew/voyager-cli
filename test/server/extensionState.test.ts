import {
  BRIDGE_PATHS,
  bridgePath,
  BRIDGE_SITES,
  OP_NAMES,
  type BridgeSite,
  type CatalogRefreshResult,
  type JobSubmitResponse,
  type OpName,
  type SiteBridgeStatus,
} from '@voyager-crew/bridge-protocol';
import { afterEach, describe, expect, it } from 'vitest';

import type { JobDetail } from '../../src/jobs/jobStore';
import { checkOpGate, ExtensionState } from '../../src/server/extensionState';
import { FakeExtension, pairFake } from '../helpers/fakeExtension';
import { data, errorCode, startTestServer, until, type TestServer } from '../helpers/server';

const ALL_OPS_SET: ReadonlySet<OpName> = new Set(OP_NAMES);
const ALL_OPS_LIST = OP_NAMES.map((name) => ({ name, v: 1 }));
const GOOGLE_AI_SITES: readonly BridgeSite[] = ['gemini', 'flow', 'flowmusic', 'notebooklm'];

let t: TestServer | undefined;
let fake: FakeExtension | undefined;

afterEach(async () => {
  await fake?.stop();
  await t?.close();
  fake = undefined;
  t = undefined;
});

describe('mixed-version extension capability gating', () => {
  it('allows chatgpt via legacy global ops when sites is absent, and rejects Google AI sites', () => {
    const legacyState = {
      policy: 'allowed' as const,
      ops: ALL_OPS_SET,
      sites: null,
    };

    expect(checkOpGate(legacyState, 'conversation.open')).toBeUndefined();
    expect(checkOpGate(legacyState, 'conversation.open', 'chatgpt')).toBeUndefined();
    expect(checkOpGate(legacyState, 'composer.send', 'chatgpt')).toBeUndefined();

    for (const site of GOOGLE_AI_SITES) {
      for (const op of [
        'conversation.open',
        'composer.send',
        'turns.read',
        'project.list',
      ] as const) {
        const failure = checkOpGate(legacyState, op, site);
        expect(failure?.code).toBe('unsupported-op');
        expect(failure?.message).toContain(site);
        expect(failure?.message).toContain('update the Voyager extension');
        expect(failure?.error.details).toEqual({ site });
      }
    }
  });

  it('tracks ExtensionState before first poll vs after legacy ChatGPT-only poll', () => {
    const ext = new ExtensionState();

    // Before the extension has polled, gating stays deferred so jobs can queue.
    expect(ext.opNames('gemini')).toBeNull();
    expect(ext.siteFailure('gemini')).toBeUndefined();
    expect(
      checkOpGate({ policy: undefined, ops: null, sites: null }, 'conversation.open', 'gemini'),
    ).toBeUndefined();

    // After an old ChatGPT-only poll (ops populated, sites still null):
    ext.ops = ALL_OPS_LIST;
    ext.policy = { revision: 1, state: 'allowed' };
    ext.sites = null;

    expect(ext.siteFailure(undefined)).toBeUndefined();
    expect(ext.siteFailure('chatgpt')).toBeUndefined();
    expect(ext.opNames('chatgpt')?.has('composer.send')).toBe(true);

    for (const site of GOOGLE_AI_SITES) {
      expect(ext.policyFor(site)).toBeUndefined();
      expect(ext.opNames(site)).toEqual(new Set());
      const refused = ext.siteFailure(site);
      expect(refused?.code).toBe('unsupported-op');
      expect(refused?.message).toContain(site);
    }
  });

  it('enforces per-site ops strictly when sites is advertised, without falling back to global ops', () => {
    const geminiOnlyOpen: SiteBridgeStatus = {
      enabled: true,
      policy: { revision: 2, state: 'allowed' },
      ops: [{ name: 'conversation.open', v: 1 }],
    };
    const state = {
      policy: 'allowed' as const,
      ops: ALL_OPS_SET,
      sites: {
        chatgpt: {
          enabled: true,
          policy: { revision: 1, state: 'allowed' as const },
          ops: ALL_OPS_LIST,
        },
        gemini: geminiOnlyOpen,
      },
    };

    expect(checkOpGate(state, 'conversation.open', 'gemini')).toBeUndefined();
    const missingOp = checkOpGate(state, 'tools.select', 'gemini');
    expect(missingOp?.code).toBe('unsupported-op');
    expect(missingOp?.message).toContain('tools.select for gemini');

    // Site missing from `sites` is rejected even though global `ops` has every op.
    const missingSite = checkOpGate(state, 'conversation.open', 'flowmusic');
    expect(missingSite?.code).toBe('unsupported-op');
    expect(missingSite?.message).toContain('flowmusic');

    // Policy-exempt catalog.refresh is still permitted for a stale advertised site.
    const staleState = {
      policy: 'allowed' as const,
      ops: ALL_OPS_SET,
      sites: {
        gemini: { enabled: true, policy: { revision: 0, state: 'stale' as const }, ops: [] },
      },
    };
    expect(checkOpGate(staleState, 'catalog.refresh', 'gemini')).toBeUndefined();
    expect(checkOpGate(staleState, 'conversation.open', 'gemini')?.code).toBe('policy-stale');
  });

  it('rejects Google AI job submissions end-to-end against a legacy ChatGPT-only extension', async () => {
    t = await startTestServer();
    fake = new FakeExtension(t.port);
    // Old extension: no `sites` field in poll payloads.
    fake.sites = undefined;
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const status = data<{ extension: { lastPollAt: number | null } }>(
        await t!.cli('GET', BRIDGE_PATHS.status),
      );
      return status.extension.lastPollAt !== null;
    });

    for (const site of BRIDGE_SITES) {
      if (site === 'chatgpt') continue;
      const res = await t.cli('POST', BRIDGE_PATHS.jobs, {
        plugin: 'ask',
        command: 'ask',
        input: { site, prompt: 'hello', keepTab: false },
      });
      expect(res.status).toBe(400);
      expect(errorCode(res)).toBe('unsupported-op');
      expect((res.json as { error: { message: string } }).error.message).toContain(site);
    }
    expect(fake.tasks).toEqual([]);

    // Raw `composer.send` with explicit `{ site: 'gemini' }` is also rejected against ChatGPT-only.
    const rawSend = await t.cli('POST', BRIDGE_PATHS.call, {
      op: 'composer.send',
      params: { text: 'hello gemini', site: 'gemini' },
    });
    expect(rawSend.status).toBe(400);
    expect(errorCode(rawSend)).toBe('unsupported-op');
    expect((rawSend.json as { error: { message: string } }).error.message).toContain('gemini');

    // Legacy ChatGPT-only extension advertising global catalog.refresh must reject Google-host refresh.
    const rawRefresh = await t.cli('POST', BRIDGE_PATHS.call, {
      op: 'catalog.refresh',
      params: { host: 'gemini.google.com' },
    });
    expect(rawRefresh.status).toBe(400);
    expect(errorCode(rawRefresh)).toBe('unsupported-op');
    expect((rawRefresh.json as { error: { message: string } }).error.message).toContain('gemini');
    expect(fake.tasks).toEqual([]);

    const chatgptRes = await t.cli('POST', BRIDGE_PATHS.jobs, {
      plugin: 'ask',
      command: 'ask',
      input: { prompt: 'hello chatgpt', keepTab: false },
    });
    expect(chatgptRes.status).toBe(202);
  });

  it('allows catalog.refresh for gemini.google.com on a Gemini-only extension with empty ChatGPT ops', async () => {
    t = await startTestServer();
    fake = new FakeExtension(t.port, {
      'catalog.refresh': (params): CatalogRefreshResult => ({
        host: (params as { host?: string }).host ?? 'gemini.google.com',
        status: 'updated',
        revision: 4,
        extensionVersion: '2.5.0',
      }),
    });
    // Gemini-only setup: global ChatGPT ops list is empty, only sites.gemini is advertised.
    fake.ops = [];
    fake.sites = {
      gemini: {
        enabled: true,
        policy: { revision: 0, state: 'stale' },
        ops: [{ name: 'catalog.refresh', v: 1 }],
      },
    };
    await pairFake(fake, t.cli);
    fake.start();
    await until(async () => {
      const status = data<{ extension: { sites?: Partial<Record<BridgeSite, SiteBridgeStatus>> } }>(
        await t!.cli('GET', BRIDGE_PATHS.status),
      );
      return status.extension.sites?.gemini !== undefined;
    });

    const submitted = await t.cli('POST', BRIDGE_PATHS.call, {
      op: 'catalog.refresh',
      params: { host: 'gemini.google.com' },
    });
    expect(submitted.status).toBe(202);
    const { jobId } = data<JobSubmitResponse>(submitted);
    let job: JobDetail | undefined;
    await until(async () => {
      job = data<JobDetail>(await t!.cli('GET', bridgePath.job(jobId)));
      return job.status === 'succeeded' || job.status === 'failed';
    }, 5_000);
    expect(job?.status).toBe('succeeded');
    expect(fake.tasks.map((task) => [task.op, task.params])).toEqual([
      ['catalog.refresh', { host: 'gemini.google.com' }],
    ]);
  });
});
