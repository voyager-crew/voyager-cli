/**
 * `voyager notebooklm`: ask a NotebookLM notebook, `--notebook` by name, id or
 * link, or a new one (named `--new-notebook`, else from the prompt). Each
 * `--source` is uploaded into it before the prompt goes out; `--tool` switches
 * on research and Studio tools.
 */
import type { ForegroundContext, ParsedArgs } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';
import type { AskInput } from '../ask/run';
import {
  commonInput,
  conversationOptions,
  defined,
  siteConversation,
  stagedFiles,
  textOption,
  toolList,
  workspaceOption,
} from './input';

const NOTEBOOKLM_TOOLS = [
  'fast-research',
  'web',
  'deep-research',
  'audio-overview',
  'video-overview',
  'mind-map',
  'study-guide',
  'briefing',
  'report',
] as const;

export const NOTEBOOKLM_OPTIONS = {
  ...conversationOptions('notebooklm'),
  notebook: { type: 'string', summary: 'the notebook to ask (name, id or link)' },
  'new-notebook': { type: 'string', summary: 'name the new notebook (else named from the prompt)' },
  tool: { type: 'string', multiple: true, summary: `${NOTEBOOKLM_TOOLS.join(', ')} (repeatable)` },
  source: {
    type: 'string',
    multiple: true,
    summary: 'file to add to the notebook as a source before asking (repeatable)',
  },
} as const;

export async function prepareNotebookLm(
  fg: ForegroundContext,
  argv: ParsedArgs,
): Promise<AskInput> {
  const notebook = workspaceOption(argv, 'notebook');
  const name = textOption(argv, 'new-notebook', 200);
  if (name !== undefined && /[\r\n\0]/.test(name)) {
    throw failure('bad-request', '--new-notebook must be one line');
  }
  const target = await siteConversation(fg, argv, 'notebooklm');
  if (name !== undefined && (notebook !== undefined || target !== undefined)) {
    throw failure('bad-request', '--new-notebook makes a notebook; --notebook / --chat name one');
  }
  const tools = toolList(argv, NOTEBOOKLM_TOOLS);
  const common = await commonInput(fg, argv, 'notebooklm');
  return defined({
    ...common,
    notebook: notebook ?? target?.notebookId,
    conversationId: target?.conversationId,
    workspaceName: name,
    sources: await stagedFiles(fg, argv.options.source),
    tools: tools.length > 0 ? tools : undefined,
  });
}
