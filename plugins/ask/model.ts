/**
 * `--model` and `--tool`: selects the model (with `--thinking` and the site's
 * settings) and optional tools before attachments or sending.
 */
import type {
  BridgeSite,
  ModelSelection,
  ModelSelectOptions,
  ToolsSelectResult,
} from '@voyager-crew/bridge-protocol';

import type { JobContext } from '../../src/plugins/api';
import { failure } from '../../src/util/errors';

/** `current` selects nothing and keeps whatever the page has. */
export const ASK_MODELS = ['pro', 'extra-high', 'high', 'medium', 'instant', 'current'] as const;
export type AskModel = (typeof ASK_MODELS)[number];
export const DEFAULT_ASK_MODEL: AskModel = 'pro';

export const GEMINI_MODELS = [
  'auto',
  'hydrogen',
  '4-hydrogen',
  'neon',
  '4-neon',
  'carbon',
  '4-carbon',
  'current',
] as const;

export const FLOW_MODELS = [
  'nano-banana',
  'nano-banana-2.1',
  'omni',
  'omni-1.2-flash',
  'veo',
  'veo-3.1-lite',
  'current',
] as const;

export function parseAskModel(raw: unknown): AskModel {
  if (raw === undefined) return DEFAULT_ASK_MODEL;
  const found = ASK_MODELS.find((name) => name === raw);
  if (found === undefined) {
    throw failure('bad-request', `--model must be one of ${ASK_MODELS.join(', ')}`, {
      models: [...ASK_MODELS],
    });
  }
  return found;
}

/** What `ask` reports as `model`: what was asked for, what the page showed before and after. */
export interface ModelReport {
  readonly requested: string;
  readonly observed: ModelSelection | null;
  readonly previous: ModelSelection | null;
}

export async function chooseModel(ctx: JobContext, requested: AskModel): Promise<ModelReport> {
  if (requested === 'current') return { requested, observed: null, previous: null };
  const selected = await ctx.ops.call('model.select', {
    target: { preset: requested },
    capturePrevious: true,
  });
  return { requested, observed: selected.observed, previous: selected.previous ?? null };
}

export async function chooseSiteModel(
  ctx: JobContext,
  options: {
    readonly site: BridgeSite;
    readonly model?: string;
    readonly thinking?: string;
    readonly mode?: 'chat' | 'task';
    readonly modelOptions?: ModelSelectOptions;
  },
): Promise<ModelReport> {
  if (
    options.site === 'chatgpt' &&
    options.thinking === undefined &&
    options.modelOptions === undefined
  ) {
    return chooseModel(ctx, (options.model ?? DEFAULT_ASK_MODEL) as AskModel);
  }
  const hasModel = options.model !== undefined && options.model !== 'current';
  if (!hasModel && options.thinking === undefined && options.modelOptions === undefined) {
    return { requested: options.model ?? 'current', observed: null, previous: null };
  }
  const targetModel = hasModel
    ? options.model!
    : options.model === 'current'
      ? 'current'
      : options.site === 'gemini' && options.thinking !== undefined
        ? 'auto'
        : 'current';
  const selected = await ctx.ops.call('model.select', {
    target: {
      mode: options.mode === 'task' ? 'task' : 'chat',
      model: targetModel,
      ...(options.thinking === undefined ? {} : { thinking: options.thinking }),
    },
    ...(options.modelOptions === undefined ? {} : { options: options.modelOptions }),
    capturePrevious: true,
  });
  return {
    requested: options.model ?? targetModel,
    observed: selected.observed,
    previous: selected.previous ?? null,
  };
}

export async function selectTools(
  ctx: JobContext,
  tools: readonly string[] | undefined,
  exclusive = false,
): Promise<ToolsSelectResult | undefined> {
  if (!exclusive && (tools === undefined || tools.length === 0)) return undefined;
  return ctx.ops.call('tools.select', { tools: tools ?? [], ...(exclusive ? { exclusive } : {}) });
}
