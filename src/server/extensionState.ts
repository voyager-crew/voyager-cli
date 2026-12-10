import {
  isPolicyExemptOp,
  type AccountPlan,
  type BridgeSite,
  type OpCapability,
  type OpName,
  type PolicyReport,
  type PolicyState,
  type SiteBridgeStatus,
} from '@voyager-crew/bridge-protocol';

import { siteForHostname } from '../util/conversationRef';
import { type BridgeFailure, failure } from '../util/errors';

export const SITE_HOSTS: Readonly<Record<BridgeSite, string>> = {
  chatgpt: 'chatgpt.com',
  gemini: 'gemini.google.com',
  flow: 'flow.google.com',
  flowmusic: 'www.flowmusic.app',
  notebooklm: 'notebook.google.com',
  aistudio: 'aistudio.google.com',
};

/** Map a `catalog.refresh` host parameter to its canonical bridge site, if known. */
export function siteForCatalogHost(host: string): BridgeSite | undefined {
  return siteForHostname(host.trim());
}

export const SITE_LABELS: Readonly<Record<BridgeSite, string>> = {
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  flow: 'Google Flow',
  flowmusic: 'Flow Music',
  notebooklm: 'NotebookLM',
  aistudio: 'Google AI Studio',
};

function resolveGateSite(
  sites: Readonly<Partial<Record<BridgeSite, SiteBridgeStatus>>> | null | undefined,
  site: BridgeSite | undefined,
  op?: OpName,
): BridgeSite | undefined {
  if (op !== undefined && isPolicyExemptOp(op)) return site;
  if (site !== undefined) return site;
  return sites !== null && sites !== undefined ? 'chatgpt' : undefined;
}

/**
 * The failure a denied or stale extension policy means for any op. Checked
 * before the op list: the extension then declares no ops, and "unsupported"
 * would hide that the person has to act (412, not 400).
 */
export function policyFailure(
  state: PolicyState | undefined,
  op?: OpName,
  site?: BridgeSite,
): BridgeFailure | undefined {
  // `catalog.refresh` is how a stale policy gets fixed, so the policy cannot refuse it.
  if (op !== undefined && isPolicyExemptOp(op)) return undefined;
  const target = site === undefined || site === 'chatgpt' ? '' : ` for ${site}`;
  if (state === 'denied') {
    return failure('policy-denied', `the extension policy${target} does not allow the bridge`);
  }
  if (state === 'stale') {
    const host = site === undefined ? undefined : SITE_HOSTS[site];
    const paramsHint =
      site === undefined || site === 'chatgpt' ? '' : ` --params '{"host":"${host}"}'`;
    return failure(
      'policy-stale',
      `the extension policy${target} is out of date; run \`voyager call catalog.refresh${paramsHint}\` while the browser can reach voyager.nagi.fun`,
      site === undefined ? undefined : { site, host },
    );
  }
  return undefined;
}

function missingSiteSupport(site: BridgeSite): BridgeFailure {
  return failure(
    'unsupported-op',
    `the connected Voyager extension does not support ${site}; update the Voyager extension`,
    { site },
  );
}

function hasExtensionCapabilities(state: {
  readonly ops: ReadonlySet<OpName> | null;
  readonly sites?: Readonly<Partial<Record<BridgeSite, SiteBridgeStatus>>> | null;
}): boolean {
  return state.ops !== null || (state.sites !== null && state.sites !== undefined);
}

/** Check site enablement, policy, and op availability for a single op call. */
export function checkOpGate(
  state: {
    readonly policy: PolicyState | undefined;
    readonly ops: ReadonlySet<OpName> | null;
    readonly sites?: Readonly<Partial<Record<BridgeSite, SiteBridgeStatus>>> | null;
  },
  op: OpName,
  site?: BridgeSite,
): BridgeFailure | undefined {
  const effectiveSite = resolveGateSite(state.sites, site, op);
  const siteStatus = effectiveSite === undefined ? undefined : state.sites?.[effectiveSite];
  if (siteStatus !== undefined) {
    if (!siteStatus.enabled && !isPolicyExemptOp(op)) {
      return failure(
        'bridge-disabled',
        `the ${effectiveSite} bridge is disabled in the Voyager extension`,
        { site: effectiveSite },
      );
    }
    const refused = policyFailure(siteStatus.policy.state, op, effectiveSite);
    if (refused !== undefined) return refused;
    const ops = new Set(siteStatus.ops.map((entry) => entry.name));
    if (!ops.has(op) && !(isPolicyExemptOp(op) && state.ops?.has(op) === true)) {
      return failure('unsupported-op', `the extension does not offer ${op} for ${effectiveSite}`, {
        site: effectiveSite,
        available: [...ops],
      });
    }
    return undefined;
  }
  // Explicit Google AI sites must never fall back to legacy global ChatGPT ops/policy.
  if (effectiveSite !== undefined && effectiveSite !== 'chatgpt') {
    return hasExtensionCapabilities(state) ? missingSiteSupport(effectiveSite) : undefined;
  }
  const refused = policyFailure(state.policy, op, effectiveSite);
  if (refused !== undefined) return refused;
  if (state.ops !== null && !state.ops.has(op)) {
    return failure('unsupported-op', `the extension does not offer ${op}`, {
      available: [...state.ops],
    });
  }
  return undefined;
}

/** What the server last heard from the paired extension, in memory only. */
export class ExtensionState {
  lastPollAt: number | null = null;
  ops: readonly OpCapability[] | null = null;
  policy: PolicyReport | null = null;
  /** The ChatGPT plan the extension's pages last showed; null until it reports one. */
  account: AccountPlan | null = null;
  /**
   * Jobs the extension runs at once: 1 while its parallel switch is off, more once it is on.
   * Null until it polls, and from a Voyager without parallel jobs (one job at a time).
   */
  maxTasks: number | null = null;
  sites: Readonly<Partial<Record<BridgeSite, SiteBridgeStatus>>> | null = null;

  private hasCapabilities(): boolean {
    return this.ops !== null || this.sites !== null;
  }

  siteStatus(site?: BridgeSite, op?: OpName): SiteBridgeStatus | undefined {
    const effective = resolveGateSite(this.sites, site, op);
    return effective === undefined ? undefined : this.sites?.[effective];
  }

  policyFor(site?: BridgeSite, op?: OpName): PolicyState | undefined {
    const effective = resolveGateSite(this.sites, site, op);
    const siteStatus = effective === undefined ? undefined : this.sites?.[effective];
    if (siteStatus !== undefined) return siteStatus.policy.state;
    if (effective !== undefined && effective !== 'chatgpt') return undefined;
    return this.policy?.state;
  }

  opNames(site?: BridgeSite, op?: OpName): ReadonlySet<OpName> | null {
    const effective = resolveGateSite(this.sites, site, op);
    const siteStatus = effective === undefined ? undefined : this.sites?.[effective];
    if (siteStatus !== undefined) {
      const ops = new Set(siteStatus.ops.map((entry) => entry.name));
      if (
        op !== undefined &&
        isPolicyExemptOp(op) &&
        this.ops?.some((entry) => entry.name === op) === true
      ) {
        ops.add(op);
      }
      return ops;
    }
    if (effective !== undefined && effective !== 'chatgpt') {
      return this.hasCapabilities() ? new Set() : null;
    }
    return this.ops === null ? null : new Set(this.ops.map((entry) => entry.name));
  }

  siteFailure(site?: BridgeSite, op?: OpName): BridgeFailure | undefined {
    const effective = resolveGateSite(this.sites, site, op);
    const siteStatus = effective === undefined ? undefined : this.sites?.[effective];
    if (siteStatus !== undefined) {
      if (!siteStatus.enabled && !(op !== undefined && isPolicyExemptOp(op))) {
        return failure(
          'bridge-disabled',
          `the ${effective} bridge is disabled in the Voyager extension`,
          { site: effective },
        );
      }
      return policyFailure(siteStatus.policy.state, op, effective);
    }
    if (effective !== undefined && effective !== 'chatgpt') {
      return this.hasCapabilities() ? missingSiteSupport(effective) : undefined;
    }
    return policyFailure(this.policy?.state, op, effective);
  }

  forget(): void {
    this.lastPollAt = null;
    this.ops = null;
    this.policy = null;
    this.account = null;
    this.maxTasks = null;
    this.sites = null;
  }
}
