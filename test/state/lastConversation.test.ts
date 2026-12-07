import { spawn } from 'node:child_process';
import { readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  evictStaleLockIfMatching,
  readLastConversation,
  recordLastConversation,
  releaseLockIfOwned,
} from '../../src/state/lastConversation';
import { tempHome } from '../helpers/server';

const UUID = '01234567-89ab-cdef-0123-456789abcdef';
const FLOW_UUID = '11111111-2222-4333-8444-555555555555';

describe('lastConversation concurrency and locking', () => {
  it('serializes concurrent --continue writes across sites and processes without lost updates', async () => {
    const paths = await tempHome();
    try {
      await Promise.all([
        recordLastConversation(paths, {
          conversationId: UUID,
          site: 'chatgpt',
          jobId: 'j-chatgpt',
          command: 'ask',
          at: 10,
        }),
        recordLastConversation(paths, {
          conversationId: 'gem-1',
          site: 'gemini',
          jobId: 'j-gemini',
          command: 'ask',
          at: 20,
        }),
        recordLastConversation(paths, {
          conversationId: FLOW_UUID,
          site: 'flow',
          jobId: 'j-flow',
          command: 'read',
          at: 30,
        }),
        recordLastConversation(paths, {
          conversationId: 'sess-1',
          site: 'flowmusic',
          jobId: 'j-flowmusic',
          command: 'ask',
          at: 40,
        }),
        recordLastConversation(paths, {
          conversationId: UUID,
          site: 'notebooklm',
          jobId: 'j-notebooklm',
          command: 'ask',
          at: 50,
        }),
      ]);

      expect(await readLastConversation(paths, 'chatgpt')).toMatchObject({ conversationId: UUID });
      expect(await readLastConversation(paths, 'gemini')).toMatchObject({
        conversationId: 'gem-1',
      });
      expect(await readLastConversation(paths, 'flow')).toMatchObject({
        conversationId: FLOW_UUID,
      });
      expect(await readLastConversation(paths, 'flowmusic')).toMatchObject({
        conversationId: 'sess-1',
      });
      expect(await readLastConversation(paths, 'notebooklm')).toMatchObject({
        conversationId: UUID,
      });

      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
      const modulePath = join(repoRoot, 'src/state/lastConversation.ts');
      const runChild = (site: string, conversationId: string) =>
        new Promise<void>((resolve, reject) => {
          const script = [
            `import { recordLastConversation } from ${JSON.stringify(modulePath)};`,
            `await recordLastConversation({ lastConversation: ${JSON.stringify(paths.lastConversation)} }, { conversationId: ${JSON.stringify(conversationId)}, site: ${JSON.stringify(site)}, jobId: ${JSON.stringify(`j-${site}`)}, command: 'ask', at: Date.now() });`,
          ].join(' ');
          const child = spawn('bun', ['-e', script], { cwd: repoRoot, stdio: 'pipe' });
          let stderr = '';
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on('error', reject);
          child.on('close', (code) =>
            code === 0 ? resolve() : reject(new Error(`child failed (${code}): ${stderr}`)),
          );
        });

      await Promise.all([
        runChild('gemini', 'gem-proc-2'),
        runChild('flowmusic', 'sess-proc-2'),
        runChild('flow', FLOW_UUID),
        runChild('notebooklm', UUID),
      ]);

      const stored = JSON.parse(await readFile(paths.lastConversation, 'utf8')) as {
        sites?: Record<string, { conversationId: string }>;
      };
      expect(stored.sites?.chatgpt?.conversationId).toBe(UUID);
      expect(stored.sites?.gemini?.conversationId).toBe('gem-proc-2');
      expect(stored.sites?.flowmusic?.conversationId).toBe('sess-proc-2');
      expect(stored.sites?.flow?.conversationId).toBe(FLOW_UUID);
      expect(stored.sites?.notebooklm?.conversationId).toBe(UUID);
    } finally {
      await rm(paths.home, { recursive: true, force: true });
    }
  });

  it('never evicts live-PID or token-mismatched locks, and recovers dead-PID/corrupt locks', async () => {
    const paths = await tempHome();
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
      stdio: 'ignore',
    });
    try {
      const lockPath = `${paths.lastConversation}.lock`;
      const livePayload = `${JSON.stringify({ pid: sleeper.pid, token: 'live-token' })}\n`;
      await writeFile(lockPath, livePayload, { mode: 0o600 });
      const past = new Date(Date.now() - 20_000);
      await utimes(lockPath, past, past);

      // Must NOT evict the live writer despite mtime being 20s old.
      await expect(
        recordLastConversation(
          paths,
          {
            conversationId: 'should-wait',
            site: 'gemini',
            jobId: 'j-live',
            command: 'ask',
            at: 60,
          },
          { staleMs: 50, timeoutMs: 150 },
        ),
      ).rejects.toThrow(/timed out waiting/);
      expect((await stat(lockPath)).isFile()).toBe(true);
      expect(await readFile(lockPath, 'utf8')).toBe(livePayload);

      // Release or stale-eviction with mismatched token must NEVER remove a replacement lock.
      const replacementPayload = `${JSON.stringify({ pid: 999998, token: 'replacement-token' })}\n`;
      await writeFile(lockPath, replacementPayload, { mode: 0o600 });
      expect(await releaseLockIfOwned(lockPath, 'old-token')).toBe(false);
      expect(await evictStaleLockIfMatching(lockPath, { token: 'old-token' })).toBe(false);
      expect(await readFile(lockPath, 'utf8')).toBe(replacementPayload);

      // Dead-PID lockfile is recovered cleanly.
      await writeFile(lockPath, `${JSON.stringify({ pid: 999999, token: 'dead-token' })}\n`, {
        mode: 0o600,
      });
      await recordLastConversation(paths, {
        conversationId: 'gem-after-dead-lock',
        site: 'gemini',
        jobId: 'j-dead-lock',
        command: 'ask',
        at: 70,
      });
      expect(await readLastConversation(paths, 'gemini')).toMatchObject({
        conversationId: 'gem-after-dead-lock',
      });

      // Unparseable lockfile is recovered past grace period.
      await writeFile(lockPath, 'corrupt-content', { mode: 0o600 });
      await utimes(lockPath, past, past);
      await recordLastConversation(paths, {
        conversationId: 'sess-after-corrupt-lock',
        site: 'flowmusic',
        jobId: 'j-corrupt-lock',
        command: 'ask',
        at: 80,
      });
      expect(await readLastConversation(paths, 'flowmusic')).toMatchObject({
        conversationId: 'sess-after-corrupt-lock',
      });
    } finally {
      sleeper.kill('SIGKILL');
      await rm(paths.home, { recursive: true, force: true });
    }
  });
});
