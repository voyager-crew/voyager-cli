/**
 * A project or notebook as a person names it: its id (`g-p-<32 hex>` for
 * ChatGPT, UUID for Gemini/Flow/NotebookLM), a URL into it, or its display
 * name. A name is looked up on the page (`project.list`).
 */
import {
  NOTEBOOK_ID_PATTERN,
  PROJECT_ID_PATTERN,
  type BridgeSite,
  type ProjectSummary,
} from '@voyager-crew/bridge-protocol';

import type { JobContext } from '../../src/plugins/api';
import { inferSiteFromUrl, parseSiteConversationRef } from '../../src/util/conversationRef';
import { failure } from '../../src/util/errors';
import { callProjectOp } from './ops';

export type ProjectSite = 'chatgpt' | 'gemini' | 'flow' | 'notebooklm';

const ID_IN_PATH = /\/g\/(g-p-[0-9a-f]{32})(?:[-/?#]|$)/;

export function inferProjectSite(ref: string): ProjectSite | undefined {
  const text = ref.trim();
  if (PROJECT_ID_PATTERN.test(text)) return 'chatgpt';
  const site = inferSiteFromUrl(text);
  if (site === 'chatgpt' || site === 'gemini' || site === 'flow' || site === 'notebooklm') {
    return site;
  }
  return undefined;
}

/** The id `ref` spells out, or undefined when it is a name. */
export function projectIdIn(ref: string, site: BridgeSite = 'chatgpt'): string | undefined {
  const text = ref.trim();
  if (site === 'chatgpt') {
    if (PROJECT_ID_PATTERN.test(text)) return text;
    if (!/^(?:https:\/\/)?(?:chatgpt\.com|chat\.openai\.com)\//.test(text)) return undefined;
    return ID_IN_PATH.exec(text)?.[1];
  }
  if (NOTEBOOK_ID_PATTERN.test(text)) return text.toLowerCase();
  if (text.includes('/')) {
    try {
      const parsed = parseSiteConversationRef(text, site);
      return parsed.projectId ?? parsed.notebookId;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface ResolvedProject {
  readonly projectId: string;
  /** The sidebar's name, when it was looked up. */
  readonly name?: string;
}

export function pickProject(
  ref: string,
  projects: readonly ProjectSummary[],
  site: BridgeSite = 'chatgpt',
): ResolvedProject {
  const name = ref.trim();
  const found = projects.filter((project) => project.name === name);
  if (found.length === 1) return { projectId: found[0].projectId, name };
  if (found.length > 1) {
    throw failure(
      'bad-request',
      `${found.length} projects are named ${JSON.stringify(name)}: ${found
        .map((project) => project.projectId)
        .join(', ')}. Give the id instead`,
      { ids: found.map((project) => project.projectId) },
    );
  }
  const where = site === 'chatgpt' ? 'the ChatGPT sidebar' : site;
  const listCmd = site === 'notebooklm' ? 'voyager notebook list' : 'voyager project list';
  throw failure(
    'not-found',
    `no project named ${JSON.stringify(name)} in ${where}; see ${listCmd}, or give its id`,
    { known: projects.map((project) => project.name) },
  );
}

/** `ref` as a project id, asking the page for its projects only when `ref` is a name. */
export async function resolveProject(
  ctx: JobContext,
  ref: string,
  site: BridgeSite = 'chatgpt',
): Promise<ResolvedProject> {
  const id = projectIdIn(ref, site);
  if (id !== undefined) return { projectId: id };
  const { projects } = await callProjectOp(
    ctx,
    'project.list',
    site === 'chatgpt' ? {} : { site },
    site === 'chatgpt' ? undefined : { site },
  );
  return pickProject(ref, projects, site);
}
