/**
 * Multi-site FakeExtension handler factory supporting `chatgpt`, `gemini`,
 * `flow`, `flowmusic`, and `notebooklm`, including `tools.select`, `thoughts`,
 * `'media'` downloads, and notebooks/projects.
 */
import {
  BRIDGE_SITES,
  OP_NAMES,
  type BridgeSite,
  type FileCandidate,
  type OpName,
  type SiteBridgeStatus,
} from '@voyager-crew/bridge-protocol';

import { SITE_HOSTS } from '../../src/server/extensionState';
import { sha256Hex } from '../../src/util/hash';
import type { OpHandler } from './fakeExtension';

export const ALL_OPS = OP_NAMES.map((name) => ({ name, v: 1 }));

export function defaultMultiSites(): Partial<Record<BridgeSite, SiteBridgeStatus>> {
  const sites: Partial<Record<BridgeSite, SiteBridgeStatus>> = {};
  for (const site of BRIDGE_SITES) {
    sites[site] = {
      enabled: true,
      policy: { revision: 1, state: 'allowed' },
      ops:
        site === 'flowmusic' || site === 'notebooklm'
          ? ALL_OPS.filter((op) => op.name !== 'model.select' && op.name !== 'tools.select')
          : ALL_OPS,
    };
  }
  return sites;
}

export interface MultiSiteState {
  currentSite: BridgeSite;
  currentMode: 'chat' | 'task';
  readonly notebooks: Record<string, { projectId: string; name: string; files: string[] }[]>;
}

const DEFAULT_NOTEBOOK_UUID = '01234567-89ab-cdef-0123-456789abcdef';
const FLOW_PROJECT_UUID = '11111111-2222-4333-8444-555555555555';

export function createMultiSiteHandlers(initial: Partial<MultiSiteState> = {}): {
  readonly state: MultiSiteState;
  readonly handlers: Partial<Record<OpName, OpHandler>>;
} {
  const state: MultiSiteState = {
    currentSite: initial.currentSite ?? 'chatgpt',
    currentMode: initial.currentMode ?? 'chat',
    notebooks: initial.notebooks ?? {
      notebooklm: [{ projectId: DEFAULT_NOTEBOOK_UUID, name: 'Paper Notes', files: ['a.pdf'] }],
      gemini: [{ projectId: DEFAULT_NOTEBOOK_UUID, name: 'Gemini Notebook', files: [] }],
      flow: [{ projectId: FLOW_PROJECT_UUID, name: 'Flow Project', files: [] }],
      chatgpt: [],
    },
  };

  const convUrl = (site: BridgeSite, id: string) => {
    switch (site) {
      case 'chatgpt':
        return `https://chatgpt.com/c/${id}`;
      case 'gemini':
        return `https://gemini.google.com/app/${id}`;
      case 'flow':
        return `https://flow.google.com/project/${FLOW_PROJECT_UUID}`;
      case 'flowmusic':
        return `https://flowmusic.app/track/${id}`;
      case 'notebooklm':
        return `https://notebooklm.google.com/notebook/${DEFAULT_NOTEBOOK_UUID}`;
    }
  };

  const siteFiles = (site: BridgeSite): FileCandidate[] => {
    if (site === 'flow') {
      return [
        {
          kind: 'media',
          label: 'render.mp4',
          href: 'https://flow.google.com/media/render.mp4',
          controlRef: 'media-0',
        },
      ];
    }
    if (site === 'flowmusic') {
      return [
        {
          kind: 'media',
          label: 'track.mp3',
          href: 'https://flowmusic.app/media/track.mp3',
          controlRef: 'media-0',
        },
      ];
    }
    return [];
  };

  const handlers: Partial<Record<OpName, OpHandler>> = {
    'conversation.open': (params) => {
      const p = params as {
        site?: BridgeSite;
        conversationId?: string;
        tempChat?: boolean;
        gemId?: string;
        notebookId?: string;
        projectId?: string;
      };
      state.currentSite = p.site ?? 'chatgpt';
      const isGeminiNew = state.currentSite === 'gemini' && p.conversationId === undefined;
      const mode = isGeminiNew && p.tempChat !== true ? 'task' : 'chat';
      state.currentMode = mode;
      const evidence =
        isGeminiNew && p.tempChat === true ? { taskModeUnavailableReason: 'temporary-chat' } : {};
      const url =
        p.conversationId !== undefined
          ? convUrl(state.currentSite, p.conversationId)
          : `https://${SITE_HOSTS[state.currentSite]}/`;
      return {
        tabId: 7,
        url,
        docNonce: 'nonce-ms',
        ready: {
          url,
          conversationId: p.conversationId ?? null,
          loggedIn: true,
          mode,
          evidence,
        },
      };
    },
    'conversation.ready': (params) => {
      const p = params as { ensureMode?: 'chat' | 'work' | 'task'; tempChat?: boolean };
      const prevMode = state.currentMode;
      const mode =
        p.ensureMode ?? (state.currentSite === 'gemini' && p.tempChat !== true ? 'task' : 'chat');
      state.currentMode = mode === 'task' ? 'task' : 'chat';
      return {
        url: `https://${SITE_HOSTS[state.currentSite]}/`,
        conversationId: null,
        loggedIn: true,
        mode,
        ...(mode !== prevMode ? { switchedMode: { from: prevMode, to: mode } } : {}),
        evidence:
          state.currentSite === 'gemini' && p.tempChat === true && p.ensureMode === undefined
            ? { taskModeUnavailableReason: 'temporary-chat' }
            : {},
      };
    },
    'conversation.close': () => ({ closed: true }),
    'model.select': (params) => {
      const p = params as {
        target: { preset?: string; model?: string };
        capturePrevious?: boolean;
      };
      const label = p.target.preset ?? p.target.model ?? 'default';
      const observed = { modelId: label, modelLabel: label, effortIndex: null, effortMax: null };
      return {
        changed: true,
        ...(p.capturePrevious ? { previous: observed } : {}),
        observed,
        evidence: {},
      };
    },
    'tools.select': (params) => {
      const { tools } = params as { tools: string[] };
      return {
        requested: tools,
        active: tools,
        available: ['search', 'canvas', 'deep-research', 'image', 'video', 'music', 'learning'],
        changed: tools.length > 0,
        evidence: {},
      };
    },
    'composer.send': () => {
      const id =
        state.currentSite === 'flow'
          ? FLOW_PROJECT_UUID
          : state.currentSite === 'notebooklm'
            ? DEFAULT_NOTEBOOK_UUID
            : `${state.currentSite}-conv-1`;
      return {
        conversationId: id,
        url: convUrl(state.currentSite, id),
        userTurnKey: 'u-1',
      };
    },
    'turns.waitReply': async (_params, _task, tools) => {
      await tools.progress({ phase: 'thinking', textLength: 0, elapsedMs: 5 });
      return { assistantTurnKey: 'a-1', status: 'complete', elapsedMs: 10, evidence: {} };
    },
    'turns.read': () => {
      const markdown = `Reply from ${state.currentSite}`;
      const thoughts =
        state.currentSite === 'gemini' ? 'Step 1: analyze\nStep 2: synthesize' : undefined;
      return {
        markdown,
        ...(thoughts === undefined ? {} : { thoughts }),
        turnKey: 'a-1',
        textSha256: sha256Hex(markdown),
        files: siteFiles(state.currentSite),
      };
    },
    'files.download': async (params, _task, tools) => {
      const { candidate } = params as { candidate: FileCandidate };
      const bytes = Buffer.from(`bytes-of-${candidate.label}`, 'utf8');
      const mime = candidate.label.endsWith('.mp4')
        ? 'video/mp4'
        : candidate.label.endsWith('.mp3')
          ? 'audio/mpeg'
          : 'application/octet-stream';
      if (tools.uploadBlob === undefined) throw new Error('uploadBlob missing');
      return tools.uploadBlob({ name: candidate.label, bytes, mime });
    },
    'project.list': (params) => {
      const site = (params as { site?: BridgeSite }).site ?? state.currentSite;
      const list = (state.notebooks[site] ?? []).map((entry) => ({
        projectId: entry.projectId,
        name: entry.name,
      }));
      return { projects: list, evidence: {} };
    },
    'project.create': (params) => {
      const p = params as { site?: BridgeSite; name: string };
      const site = p.site ?? state.currentSite;
      const id = '22222222-3333-4444-8555-666666666666';
      state.notebooks[site] ??= [];
      state.notebooks[site].push({ projectId: id, name: p.name, files: [] });
      return {
        projectId: id,
        name: p.name,
        url: `https://${SITE_HOSTS[site]}/notebook/${id}`,
        evidence: {},
      };
    },
    'project.open': (params) => {
      const p = params as { site?: BridgeSite; projectId: string; view: 'chat' | 'sources' };
      const site = p.site ?? state.currentSite;
      return {
        projectId: p.projectId,
        url: `https://${SITE_HOSTS[site]}/notebook/${p.projectId}`,
        view: p.view,
        name: null,
        evidence: {},
      };
    },
    'project.files': (params) => {
      const p = params as { site?: BridgeSite; projectId: string };
      const site = p.site ?? state.currentSite;
      const found = (state.notebooks[site] ?? []).find((n) => n.projectId === p.projectId);
      return {
        projectId: p.projectId,
        files: (found?.files ?? []).map((name) => ({ name, uploadedAt: null })),
      };
    },
    'project.upload': (params) => {
      const p = params as { site?: BridgeSite; projectId: string; blob: { name: string } };
      const site = p.site ?? state.currentSite;
      const found = (state.notebooks[site] ?? []).find((n) => n.projectId === p.projectId);
      if (found && !found.files.includes(p.blob.name)) found.files.push(p.blob.name);
      const files = (found?.files ?? [p.blob.name]).map((name) => ({ name, uploadedAt: null }));
      return {
        projectId: p.projectId,
        uploaded: { name: p.blob.name, uploadedAt: null },
        files,
        evidence: {},
      };
    },
    'project.remove': (params) => {
      const p = params as { site?: BridgeSite; projectId: string; name: string };
      const site = p.site ?? state.currentSite;
      const found = (state.notebooks[site] ?? []).find((n) => n.projectId === p.projectId);
      if (found) found.files = found.files.filter((f) => f !== p.name);
      const files = (found?.files ?? []).map((name) => ({ name, uploadedAt: null }));
      return {
        projectId: p.projectId,
        removed: p.name,
        files,
        evidence: {},
      };
    },
  };

  return { state, handlers };
}
