/**
 * Official `project` plugin: projects and their files ("sources") across
 * ChatGPT, Gemini, Google Flow, and NotebookLM.
 */
import { definePlugin } from '../../src/plugins/api';
import {
  presentProjectResult,
  prepareProjectCommand,
  type ProjectInput,
  requiredOpsForProject,
  runProjectCommand,
} from './actions';
import type { ProjectSite } from './resolve';

export type { ProjectInput };

const ALLOWED_SITES: readonly ProjectSite[] = ['chatgpt', 'gemini', 'flow', 'notebooklm'];
const USAGE =
  'usage: voyager project list | create <name> | open <project> [--view chat|sources] | files <project> | upload <project> <file|folder> | remove <project> <file name> [--yes] [--site chatgpt|gemini|flow|notebooklm]';

export const projectPlugin = definePlugin({
  name: 'project',
  apiVersion: 1,
  requiresOps: ['conversation.open', 'conversation.close'],
  commands: {
    project: {
      summary: 'Projects/Notebooks: list, create, open, and list, upload or remove files',
      args: [
        { name: 'action', summary: 'list | create | open | files | upload | remove' },
        { name: 'args', summary: 'the project (name, id, or URL), then a file', variadic: true },
      ],
      options: {
        site: {
          type: 'string',
          summary: 'target site: chatgpt (default), gemini, flow, or notebooklm',
        },
        view: {
          type: 'string',
          summary: 'for open: chat (default) or sources',
        },
        yes: {
          type: 'boolean',
          summary: 'remove without asking (required without a terminal); removal cannot be undone',
        },
        'keep-tab': { type: 'boolean', summary: 'leave the bridge tab open afterwards' },
      },
      prepare: (fg, argv) =>
        prepareProjectCommand(fg, argv, {
          commandName: 'project',
          defaultSite: 'chatgpt',
          allowedSites: ALLOWED_SITES,
          usage: USAGE,
        }),
      requiredOps: requiredOpsForProject,
      conflictKey: (input: ProjectInput) =>
        input.action === 'create' || input.action === 'upload' || input.action === 'remove'
          ? `project changes ${input.site ?? 'chatgpt'}`
          : undefined,
      run: runProjectCommand,
      present: presentProjectResult,
    },
  },
});
