/**
 * `voyager aistudio`: one run in Google AI Studio. `--model` is the model id
 * (`gemini-4-neon`, `gemini-nano-banana-3`, `lyria-3.5`…): a new chat opens on
 * it, and one `model.select` checks it and sets the run settings beside it.
 * Google Search grounding is on by default there; `--no-search` switches every
 * tool off but the `--tool`s given. Music (Lyria) sessions are never saved, so
 * they cannot be continued.
 */
import {
  IMAGE_BACKGROUNDS,
  MAX_SYSTEM_INSTRUCTION_LENGTH,
  type ModelSelectOptions,
} from '@voyager-crew/bridge-protocol';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { ForegroundContext, ParsedArgs } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import {
  aspectOption,
  choiceOption,
  commonInput,
  conversationOptions,
  countOption,
  defined,
  modelOptions,
  siteConversation,
  textOption,
  toolList,
} from './input';

const AISTUDIO_TOOLS = [
  'search',
  'url-context',
  'code-execution',
  'structured-outputs',
  'function-calling',
  'image-search',
] as const;
const AISTUDIO_THINKING = ['minimal', 'low', 'medium', 'high', 'extra-high'] as const;
const FORMATS = ['images-only', 'images-and-text'] as const;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const AISTUDIO_OPTIONS = {
  ...conversationOptions('aistudio'),
  model: { type: 'string', summary: 'the model id (required), e.g. gemini-4-neon, lyria-3.5' },
  thinking: { type: 'string', summary: `thinking level: ${AISTUDIO_THINKING.join(', ')}` },
  tool: { type: 'string', multiple: true, summary: `${AISTUDIO_TOOLS.join(', ')} (repeatable)` },
  'no-search': {
    type: 'boolean',
    summary: 'switch Google Search grounding (on by default) and every tool not named off',
  },
  system: { type: 'string', summary: 'system instructions: the text, or @file for a file' },
  aspect: { type: 'string', summary: 'aspect ratio, e.g. 16:9, or auto' },
  resolution: { type: 'string', summary: 'resolution by its menu text, e.g. 1K, 2K, 720p' },
  duration: { type: 'string', summary: 'video length in seconds, e.g. 4' },
  count: { type: 'string', summary: 'how many to make at once, 1-8 (where the model offers it)' },
  format: { type: 'string', summary: 'image models: images-only or images-and-text' },
  background: { type: 'string', summary: 'image models: auto, opaque or transparent' },
} as const;

function modelId(argv: ParsedArgs): string {
  const model = textOption(argv, 'model', 128);
  if (model === undefined) {
    throw failure('bad-request', '--model is required: the AI Studio model id, e.g. gemini-4-neon');
  }
  if (!MODEL_ID.test(model)) {
    throw failure('bad-request', `--model needs a model id (letters, digits, . - _), got ${model}`);
  }
  return model;
}

/** `--system text` as given, `--system @file` read from that file (relative to the cwd). */
async function systemOption(fg: ForegroundContext, argv: ParsedArgs): Promise<string | undefined> {
  const raw = argv.options.system;
  if (raw === undefined) return undefined;
  const value = String(raw);
  let text = value;
  if (value.startsWith('@')) {
    const path = resolve(fg.cwd, value.slice(1));
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      throw failure('bad-request', `cannot read --system file ${path}: ${String(error)}`);
    }
  }
  if (text.length > MAX_SYSTEM_INSTRUCTION_LENGTH) {
    throw failure(
      'bad-request',
      `--system is too long (at most ${MAX_SYSTEM_INSTRUCTION_LENGTH} characters)`,
    );
  }
  return text.trim();
}

async function runOptions(
  fg: ForegroundContext,
  argv: ParsedArgs,
): Promise<ModelSelectOptions | undefined> {
  const raw = textOption(argv, 'aspect', 16);
  return modelOptions({
    aspectRatio: raw?.toLowerCase() === 'auto' ? 'Auto' : aspectOption(argv),
    resolution: textOption(argv, 'resolution', 32),
    duration: textOption(argv, 'duration', 16),
    count: countOption(argv, 8),
    outputFormat: choiceOption(argv, 'format', FORMATS),
    background: choiceOption(argv, 'background', IMAGE_BACKGROUNDS),
    systemInstruction: await systemOption(fg, argv),
  });
}

export async function prepareAiStudio(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  const model = modelId(argv);
  const tools = toolList(argv, AISTUDIO_TOOLS);
  const noSearch = argv.options['no-search'] === true;
  if (noSearch && tools.includes('search')) {
    throw failure('bad-request', '--no-search and --tool search cannot be combined');
  }
  const continues = argv.options.chat !== undefined || argv.options.continue === true;
  if (continues && model.toLowerCase().startsWith('lyria')) {
    throw failure('bad-request', 'AI Studio never saves music sessions: drop --chat / --continue');
  }
  const target = await siteConversation(fg, argv, 'aistudio');
  const common = await commonInput(fg, argv, 'aistudio');
  return defined({
    ...common,
    // A new chat opens on the model; `model.select` checks it and sets the run settings.
    openModel: target === undefined ? model : undefined,
    conversationId: target?.conversationId,
    model,
    thinking: choiceOption(argv, 'thinking', AISTUDIO_THINKING),
    modelOptions: await runOptions(fg, argv),
    tools: tools.length > 0 ? tools : undefined,
    toolsExclusive: noSearch ? true : undefined,
  });
}
