/**
 * Ergonomic `notebook` plugin for NotebookLM and Gemini Notebooks:
 *   voyager notebook list | create <name> | open <notebook> | files <notebook>
 *                    | upload <notebook> <file|folder> | remove <notebook> <file>
 */
import { definePlugin } from '../../src/plugins/api';
import {
  presentProjectResult,
  prepareProjectCommand,
  type ProjectInput,
  requiredOpsForProject,
  runProjectCommand,
} from '../project/actions';
import type { ProjectSite } from '../project/resolve';

const ALLOWED_SITES: readonly ProjectSite[] = ['notebooklm', 'gemini'];
const USAGE =
  'usage: voyager notebook list | create <name> | open <notebook> | files <notebook> | upload <notebook> <file|folder> | remove <notebook> <file name> [--yes] [--site notebooklm|gemini]';

export const notebookPlugin = definePlugin({
  name: 'notebook',
  apiVersion: 1,
  requiresOps: ['conversation.open', 'conversation.close'],
  commands: {
    notebook: {
      summary: 'NotebookLM / Gemini Notebooks: list, create, open, and manage source files',
      args: [
        { name: 'action', summary: 'list | create | open | files | upload | remove' },
        { name: 'args', summary: 'the notebook (name, UUID, or URL), then a file', variadic: true },
      ],
      options: {
        site: {
          type: 'string',
          summary: 'target site: notebooklm (default) or gemini',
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
          commandName: 'notebook',
          defaultSite: 'notebooklm',
          allowedSites: ALLOWED_SITES,
          usage: USAGE,
        }),
      requiredOps: requiredOpsForProject,
      conflictKey: (input: ProjectInput) =>
        input.action === 'create' || input.action === 'upload' || input.action === 'remove'
          ? `project changes ${input.site ?? 'notebooklm'}`
          : undefined,
      run: runProjectCommand,
      present: presentProjectResult,
    },
  },
});
