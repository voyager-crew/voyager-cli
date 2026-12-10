/**
 * The site commands' flags, read in the foreground: what each becomes in the
 * job input, and the clear `bad-request` a wrong one gets before any submit.
 */
import { describe, expect, it } from 'vitest';

import type { AskInput } from '../../plugins/ask/run';
import { sitesPlugin } from '../../plugins/sites/index';
import { siteOps } from '../../plugins/sites/input';
import { parse, WAIT_OPTIONS } from '../../src/cli/args';
import type { ForegroundContext } from '../../src/plugins/api';

type Site = keyof typeof sitesPlugin.commands;

const NOTEBOOK = '0b8e1c3a-1111-2222-3333-444455556666';

function foreground(last?: { conversationId: string }): ForegroundContext {
  return {
    cwd: '/',
    stagingDir: () => Promise.reject(new Error('no staging in this test')),
    note: () => {},
    lastConversation: async () => last,
  };
}

function prepare(site: Site, argv: string[], last?: { conversationId: string }): Promise<AskInput> {
  const def = sitesPlugin.commands[site];
  return def.prepare(foreground(last), parse(argv, { ...WAIT_OPTIONS, ...def.options }));
}

async function refusal(site: Site, argv: string[]): Promise<string> {
  try {
    await prepare(site, argv);
  } catch (thrown) {
    const error = thrown as { code?: string; message?: string };
    expect(error.code).toBe('bad-request');
    return String(error.message);
  }
  throw new Error(`voyager ${site} ${argv.join(' ')} was accepted`);
}

describe('the prompt', () => {
  it('comes from --prompt or the words after the command, never both, never neither', async () => {
    expect((await prepare('flowmusic', ['--prompt', ' rain '])).prompt).toBe('rain');
    expect((await prepare('flowmusic', ['soft', 'rain'])).prompt).toBe('soft rain');
    expect(await refusal('flowmusic', ['--prompt', 'a', 'b'])).toContain('not both');
    expect(await refusal('flowmusic', [])).toContain('usage: voyager flowmusic --prompt');
    expect(await refusal('gemini', ['--prompt', '  '])).toContain('usage: voyager gemini');
  });
});

describe('voyager flowmusic', () => {
  it('sets the three menus in one model.select and asks for length and vocals in the prompt', async () => {
    const input = await prepare('flowmusic', [
      'rain',
      '--model',
      'Lyria 3 Pro',
      '--lyrics',
      'Pro',
      '--producer',
      'fast',
      '--instrumental',
      '--length',
      '1m30s',
    ]);
    expect(input.prompt).toBe(
      'rain\n\nInstrumental only, no vocals.\nLength: about 1 minute 30 seconds.',
    );
    expect(input).toMatchObject({
      site: 'flowmusic',
      model: 'Lyria 3 Pro',
      modelOptions: { ghostwriter: 'pro', producer: 'fast' },
    });
    expect(input.tools).toBeUndefined();
    expect(input.conversationId).toBeUndefined();
    const plain = await prepare('flowmusic', ['x', '--instrumental']);
    expect(plain.model).toBeUndefined();
    expect(siteOps(plain)).not.toContain('model.select');
  });

  it('reads --length as seconds or minutes and refuses anything else', async () => {
    for (const [raw, phrase] of [
      ['30s', 'about 30 seconds'],
      ['90', 'about 1 minute 30 seconds'],
      ['2m', 'about 2 minutes'],
      ['1m1s', 'about 1 minute 1 second'],
    ]) {
      expect((await prepare('flowmusic', ['x', '--length', raw])).prompt).toBe(
        `x\n\nLength: ${phrase}.`,
      );
    }
    for (const bad of ['long', '0s', '31m', '1h', 's', '1.5m']) {
      expect(await refusal('flowmusic', ['x', '--length', bad])).toContain('--length must be');
    }
    expect(await refusal('flowmusic', ['x', '--lyrics', 'great'])).toContain('--lyrics');
    expect(await refusal('flowmusic', ['x', '--producer', 'slow'])).toContain('--producer');
  });

  it('continues the last Flow Music session, and refuses a link from another site', async () => {
    const input = await prepare('flowmusic', ['x', '--continue'], { conversationId: 's-1' });
    expect(input.conversationId).toBe('s-1');
    expect(await refusal('flowmusic', ['x', '--continue'])).toContain('no earlier Flow Music');
    expect(await refusal('flowmusic', ['x', '--chat', 'https://chatgpt.com/c/abc'])).toContain(
      'not flowmusic',
    );
    expect(await refusal('flowmusic', ['x', '--chat', 'a', '--continue'])).toContain(
      'cannot be combined',
    );
    expect(await refusal('flowmusic', ['x', '--model', 'x'.repeat(201)])).toContain('too long');
  });
});

describe('voyager flow', () => {
  it('puts every setting in one model.select, and --project names the project', async () => {
    const input = await prepare('flow', [
      'a cat',
      '--media',
      'Video',
      '--video-type',
      'frames',
      '--aspect',
      '9:16',
      '--duration',
      '8s',
      '--resolution',
      '360p',
      '--count',
      '4',
      '--agent',
      '--project',
      `https://flow.google.com/project/${NOTEBOOK}`,
    ]);
    expect(input.project).toBe(`https://flow.google.com/project/${NOTEBOOK}`);
    expect(input.modelOptions).toEqual({
      mediaMode: 'video',
      videoType: 'frames',
      aspectRatio: '9:16',
      duration: '8s',
      resolution: '360p',
      count: 4,
      agentMode: true,
    });
    expect(siteOps(input)).not.toContain('project.create');
    // Flow Agent goes off even with no other setting: new projects open with it on.
    const plain = await prepare('flow', ['a cat']);
    expect(plain.modelOptions).toEqual({ agentMode: false });
    expect(siteOps(plain)).toEqual(expect.arrayContaining(['project.create', 'model.select']));
  });

  it.each([
    [['--media', 'audio'], '--media must be one of image, video'],
    [['--video-type', 'frames'], '--video-type needs --media video'],
    [
      [
        '--media',
        'video',
        '--video-type',
        'frames',
        '--attach',
        'a',
        '--attach',
        'b',
        '--attach',
        'c',
      ],
      'at most two --attach',
    ],
    [['--count', '0'], '--count must be a whole number from 1 to 4'],
    [['--count', '5'], '--count must be a whole number from 1 to 4'],
    [['--aspect', 'wide'], '--aspect must be a ratio'],
    [['--resolution', '1080p'], '--resolution must be one of 360p, 720p'],
  ])('refuses %j', async (flags, message) => {
    expect(await refusal('flow', ['x', ...flags])).toContain(message);
  });
});

describe('voyager gemini', () => {
  it('confirms Deep Research on its own, and carries the open extras', async () => {
    const research = await prepare('gemini', ['x', '--tool', 'deep-research', '--tool', 'Search']);
    expect(research.tools).toEqual(['deep-research', 'search']);
    expect(research.autoConfirmResearch).toBe(true);
    expect(
      (await prepare('gemini', ['x', '--tool', 'canvas'])).autoConfirmResearch,
    ).toBeUndefined();
    expect(await prepare('gemini', ['x', '--temp', '--gem', 'g1'])).toMatchObject({
      tempChat: true,
      gemId: 'g1',
    });
    expect(
      (await prepare('gemini', ['x', '--chat', 'gemini.google.com/app/abc123'])).conversationId,
    ).toBe('abc123');
  });

  it.each([
    [['--tool', 'maps'], '--tool must be one of image, video, music'],
    [['--mode', 'work'], '--mode must be one of chat, task'],
    [['--thinking', 'extreme'], '--thinking must be one of low, medium, high'],
    [['--gem', 'gemini.google.com/app/x'], 'not a Gemini Gem link'],
    [['--temp', '--chat', 'abc123'], '--temp opens a new chat'],
    [['--notebook', 'nb', '--chat', 'abc123'], '--notebook opens a new chat'],
  ])('refuses %j', async (flags, message) => {
    expect(await refusal('gemini', ['x', ...flags])).toContain(message);
  });
});

describe('voyager notebooklm', () => {
  it('asks a notebook by name or id, or a new one, with its tools', async () => {
    const input = await prepare('notebooklm', ['x', '--notebook', NOTEBOOK, '--tool', 'mind-map']);
    expect(input).toMatchObject({ notebook: NOTEBOOK, tools: ['mind-map'] });
    expect(siteOps(input)).not.toContain('project.create');
    const created = await prepare('notebooklm', ['x', '--new-notebook', 'Reading list']);
    expect(created.workspaceName).toBe('Reading list');
    expect(siteOps(created)).toContain('project.create');
  });

  it.each([
    [['--notebook', NOTEBOOK, '--new-notebook', 'n'], '--new-notebook makes a notebook'],
    [['--new-notebook', 'a\nb'], 'must be one line'],
    [['--notebook', NOTEBOOK, '--tool', 'podcast'], '--tool must be one of fast-research'],
  ])('refuses %j', async (flags, message) => {
    expect(await refusal('notebooklm', ['x', ...flags])).toContain(message);
  });
});

describe('voyager aistudio', () => {
  it('needs --model, opens the new chat on it and sends it with the run settings', async () => {
    expect(await refusal('aistudio', ['hi'])).toContain('--model is required');
    expect(await refusal('aistudio', ['hi', '--model', 'a b'])).toContain('model id');
    const input = await prepare('aistudio', [
      'hi',
      '--model',
      'gemini-4-neon',
      '--thinking',
      'extra-high',
      '--system',
      'Be brief.',
      '--tool',
      'url-context',
      '--tool',
      'code-execution',
      '--aspect',
      'auto',
      '--count',
      '2',
      '--background',
      'transparent',
    ]);
    expect(input).toMatchObject({
      openModel: 'gemini-4-neon',
      model: 'gemini-4-neon',
      thinking: 'extra-high',
      modelOptions: {
        aspectRatio: 'Auto',
        count: 2,
        background: 'transparent',
        systemInstruction: 'Be brief.',
      },
      tools: ['url-context', 'code-execution'],
    });
    expect(input.toolsExclusive).toBeUndefined();
  });

  it('turns --no-search into an exclusive tools.select and refuses it with --tool search', async () => {
    const input = await prepare('aistudio', [
      'x',
      '--model',
      'm',
      '--no-search',
      '--tool',
      'url-context',
    ]);
    expect(input).toMatchObject({ tools: ['url-context'], toolsExclusive: true });
    const bare = await prepare('aistudio', ['x', '--model', 'm', '--no-search']);
    expect(siteOps(bare)).toContain('tools.select');
    expect(
      await refusal('aistudio', ['x', '--model', 'm', '--no-search', '--tool', 'search']),
    ).toContain('cannot be combined');
    expect(await refusal('aistudio', ['x', '--model', 'm', '--tool', 'canvas'])).toContain(
      '--tool',
    );
  });

  it('refuses bad settings and continuing a music session', async () => {
    for (const [flag, value] of [
      ['--thinking', 'huge'],
      ['--format', 'gif'],
      ['--background', 'clear'],
      ['--aspect', 'wide'],
      ['--count', '9'],
    ]) {
      expect(await refusal('aistudio', ['x', '--model', 'm', flag, value])).toContain(flag);
    }
    expect(
      await refusal('aistudio', ['x', '--model', 'm', '--system', '@/no/such/file']),
    ).toContain('cannot read --system');
    expect(await refusal('aistudio', ['x', '--model', 'lyria-3.5', '--continue'])).toContain(
      'never saves music',
    );
  });

  it('opens an existing prompt from its link', async () => {
    const id = '11XVTPnE30jhqOL4MF9fogEyHKkw4_nES';
    const input = await prepare('aistudio', [
      'again',
      '--model',
      'gemini-4-neon',
      '--chat',
      `https://aistudio.google.com/prompts/${id}`,
    ]);
    expect(input.conversationId).toBe(id);
    expect(input.openModel).toBeUndefined();
  });
});
