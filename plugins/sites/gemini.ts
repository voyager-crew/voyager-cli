/**
 * `voyager gemini`: ask Gemini. `--model` takes auto, hydrogen, neon, carbon
 * (or the menu text); `--thinking` and `--mode` go with it in one
 * `model.select`. `--tool` switches on Gemini's tools; Deep Research confirms
 * its own plan. `--notebook` asks in a Gemini notebook by name, id or link.
 */
import type { ForegroundContext, ParsedArgs } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import {
  choiceOption,
  commonInput,
  conversationOptions,
  defined,
  gemOption,
  siteConversation,
  textOption,
  THINKING_LEVELS,
  toolList,
  workspaceOption,
} from './input';

const GEMINI_TOOLS = [
  'image',
  'video',
  'music',
  'canvas',
  'search',
  'deep-research',
  'learning',
] as const;

export const GEMINI_OPTIONS = {
  ...conversationOptions('gemini'),
  model: { type: 'string', summary: 'auto, hydrogen, neon, carbon, or the menu text' },
  thinking: { type: 'string', summary: 'thinking level: low, medium or high' },
  mode: { type: 'string', summary: 'chat (default for a new chat) or task' },
  tool: { type: 'string', multiple: true, summary: `${GEMINI_TOOLS.join(', ')} (repeatable)` },
  temp: { type: 'boolean', summary: 'a temporary chat, kept out of the history (chat mode only)' },
  gem: { type: 'string', summary: 'ask this Gem (its id or link)' },
  notebook: { type: 'string', summary: 'ask in this Gemini notebook (name, id or link)' },
  'auto-confirm-research': {
    type: 'boolean',
    summary: "start Deep Research's plan without a click (on with --tool deep-research)",
  },
} as const;

export async function prepareGemini(fg: ForegroundContext, argv: ParsedArgs): Promise<AskInput> {
  const mode = choiceOption(argv, 'mode', ['chat', 'task'] as const);
  const temp = argv.options.temp === true;
  if (temp && mode === 'task') {
    throw failure('mode-unavailable', 'Gemini Temporary Chat does not support task mode.');
  }
  const tools = toolList(argv, GEMINI_TOOLS);
  const notebook = workspaceOption(argv, 'notebook');
  const gem = gemOption(argv);
  const target = await siteConversation(fg, argv, 'gemini');
  if (temp && target !== undefined) {
    throw failure('bad-request', '--temp opens a new chat; --chat and --continue already name one');
  }
  const common = await commonInput(fg, argv, 'gemini');
  return defined({
    ...common,
    model: textOption(argv, 'model', 200),
    thinking: choiceOption(argv, 'thinking', THINKING_LEVELS),
    mode,
    tools: tools.length > 0 ? tools : undefined,
    tempChat: temp ? true : undefined,
    gemId: gem ?? target?.gemId,
    notebook: notebook ?? target?.notebookId,
    conversationId: target?.conversationId,
    autoConfirmResearch:
      argv.options['auto-confirm-research'] === true || tools.includes('deep-research')
        ? true
        : undefined,
  });
}
