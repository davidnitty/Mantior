import type { CallSiteState } from './state';

/**
 * Pure verification logic: given the stored fingerprints and the fingerprints
 * a re-scan found, decide what happened to each call site.
 *
 * No git, no database, no network - so the rules can be tested in isolation
 * and the service around it stays a thin shell.
 */

/** A stored fingerprint and its current state. */
export interface FingerprintState {
  fingerprint: string;
  state: CallSiteState;
}

/** The new state of one fingerprint after a check. */
export interface SiteOutcome {
  fingerprint: string;
  state: CallSiteState;
}

/**
 * After a merge: an expected-absent fingerprint is `verified` when the
 * re-scan no longer finds it, and `partial` when it is still present.
 */
export function evaluateMerge(
  sites: readonly FingerprintState[],
  present: ReadonlySet<string>,
): SiteOutcome[] {
  return sites
    .filter(
      site =>
        site.state === 'proposed' ||
        site.state === 'merged_unverified' ||
        site.state === 'partial' ||
        site.state === 'unverifiable',
    )
    .map(site => ({
      fingerprint: site.fingerprint,
      state: present.has(site.fingerprint) ? 'partial' : 'verified',
    }));
}

/**
 * At the current HEAD: a verified site that reappears is a `regression`;
 * a partial or unverifiable site that is gone is now `verified`.
 */
export function evaluateHead(
  sites: readonly FingerprintState[],
  present: ReadonlySet<string>,
): SiteOutcome[] {
  const outcomes: SiteOutcome[] = [];
  for (const site of sites) {
    if (site.state === 'verified' || site.state === 'regression') {
      outcomes.push({
        fingerprint: site.fingerprint,
        state: present.has(site.fingerprint) ? 'regression' : 'verified',
      });
    } else if (
      site.state === 'partial' ||
      site.state === 'merged_unverified' ||
      site.state === 'unverifiable'
    ) {
      outcomes.push({
        fingerprint: site.fingerprint,
        state: present.has(site.fingerprint) ? 'partial' : 'verified',
      });
    }
  }
  return outcomes;
}
