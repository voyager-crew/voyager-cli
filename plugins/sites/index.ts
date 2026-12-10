/**
 * Official `sites` plugin: one command per Google site the extension bridges
 * (`voyager gemini`, `flow`, `flowmusic`, `notebooklm`, `aistudio`). Each reads
 * its own flags into an `AskInput` for its site; the job is `ask`'s
 * (`../ask/run.ts`), checked against that site's switch, policy and ops.
 */
import {
  type CommandDef,
  conversationConflictKey,
  definePlugin,
  type ForegroundContext,
  type OptionDef,
  type ParsedArgs,
} from '../../src/plugins/api';
import { type AskInput, runAsk } from '../ask/run';
import { presentResponse } from '../shared/response';
import { AISTUDIO_OPTIONS, prepareAiStudio } from './aistudio';
import { FLOW_OPTIONS, prepareFlow } from './flow';
import { FLOWMUSIC_OPTIONS, prepareFlowMusic } from './flowmusic';
import { GEMINI_OPTIONS, prepareGemini } from './gemini';
import { COMMON_OPTIONS, siteOps } from './input';
import { NOTEBOOKLM_OPTIONS, prepareNotebookLm } from './notebooklm';

function siteCommand(spec: {
  readonly summary: string;
  readonly options: Readonly<Record<string, OptionDef>>;
  readonly prepare: (fg: ForegroundContext, argv: ParsedArgs) => Promise<AskInput>;
}): CommandDef<AskInput> {
  return {
    summary: spec.summary,
    args: [{ name: 'prompt', summary: 'the message to send (or --prompt)', variadic: true }],
    options: { ...COMMON_OPTIONS, ...spec.options },
    prepare: spec.prepare,
    requiredOps: siteOps,
    // Two jobs typing into one conversation from two tabs at once.
    conflictKey: (input) =>
      input.conversationId === undefined
        ? undefined
        : conversationConflictKey(input.conversationId),
    run: runAsk,
    present: presentResponse,
  };
}

export const sitesPlugin = definePlugin({
  name: 'sites',
  apiVersion: 1,
  // Each command names its site's ops (`requiredOps`); none of them runs on ChatGPT.
  requiresOps: [],
  commands: {
    gemini: siteCommand({
      summary: 'Ask Gemini (a new chat, or --chat / --continue) and save the reply',
      options: GEMINI_OPTIONS,
      prepare: prepareGemini,
    }),
    flow: siteCommand({
      summary: 'Make images or videos on Google Flow and save them under files/',
      options: FLOW_OPTIONS,
      prepare: prepareFlow,
    }),
    flowmusic: siteCommand({
      summary: 'Make a song on Flow Music and save the tracks under files/',
      options: FLOWMUSIC_OPTIONS,
      prepare: prepareFlowMusic,
    }),
    notebooklm: siteCommand({
      summary: 'Ask a NotebookLM notebook, optionally adding sources first',
      options: NOTEBOOKLM_OPTIONS,
      prepare: prepareNotebookLm,
    }),
    aistudio: siteCommand({
      summary:
        'Run a prompt in Google AI Studio (text, image, video or music) and save the reply and media',
      options: AISTUDIO_OPTIONS,
      prepare: prepareAiStudio,
    }),
  },
});
