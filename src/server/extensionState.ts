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

import { type BridgeFailure, failure } from '../util/errors';

export const SITE_HOSTS: Readonly<Record<BridgeSite, string>> = {
  chatgpt: 'chatgpt.com',
  gemini: 'gemini.google.com',
  flow: 'flow.google.com',
  flowmusic: 'flowmusic.app',
  notebooklm: 'notebooklm.google.com',
};

export const SITE_LABELS: Readonly<Record<BridgeSite, string>> = {
  chatgpt: 'ChatGPT',
  gemini: 'Gemini',
  flow: 'Google Flow',
  flowmusic: 'Flow Music',
  notebooklm: 'NotebookLM',
};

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
  const siteStatus = site === undefined ? undefined : state.sites?.[site];
  if (siteStatus !== undefined) {
    if (!siteStatus.enabled && !isPolicyExemptOp(op)) {
      return failure('bridge-disabled', `the ${site} bridge is disabled in the Voyager extension`, {
        site,
      });
    }
    const refused = policyFailure(siteStatus.policy.state, op, site);
    if (refused !== undefined) return refused;
    const ops = new Set(siteStatus.ops.map((entry) => entry.name));
    if (!ops.has(op)) {
      return failure('unsupported-op', `the extension does not offer ${op} for ${site}`, {
        site,
        available: [...ops],
      });
    }
    return undefined;
  }
  const refused = policyFailure(state.policy, op, site);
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

  siteStatus(site?: BridgeSite): SiteBridgeStatus | undefined {
    return site === undefined ? undefined : this.sites?.[site];
  }

  policyFor(site?: BridgeSite): PolicyState | undefined {
    return this.siteStatus(site)?.policy.state ?? this.policy?.state;
  }

  opNames(site?: BridgeSite): ReadonlySet<OpName> | null {
    const siteOps = this.siteStatus(site)?.ops;
    if (siteOps !== undefined) return new Set(siteOps.map((op) => op.name));
    return this.ops === null ? null : new Set(this.ops.map((op) => op.name));
  }

  siteFailure(site?: BridgeSite, op?: OpName): BridgeFailure | undefined {
    const siteStatus = this.siteStatus(site);
    if (siteStatus !== undefined) {
      if (!siteStatus.enabled && !(op !== undefined && isPolicyExemptOp(op))) {
        return failure(
          'bridge-disabled',
          `the ${site} bridge is disabled in the Voyager extension`,
          { site },
        );
      }
      return policyFailure(siteStatus.policy.state, op, site);
    }
    return policyFailure(this.policy?.state, op, site);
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
