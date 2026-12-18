/**
 * The migration state machine.
 *
 * Per call site:
 *
 *   detected -> proposed -> merged_unverified -> verified
 *        \-> abandoned, unverifiable, partial, regression
 *
 * A migration (the Issue) is the aggregate of its call sites. It is only
 * **verified** when every proposed call site is verified. A repository with
 * 12 call sites where 10 were fixed and 2 stayed is `partial`, never closed.
 *
 * `detected` sites (found by the scanner but not touched by the PR) do not
 * take part in the aggregate: they were never claimed to be absent.
 */

/** The state of one call site. */
export type CallSiteState =
  | 'detected'
  | 'proposed'
  | 'merged_unverified'
  | 'verified'
  | 'partial'
  | 'regression'
  | 'abandoned'
  | 'unverifiable';

/** The state of a migration (the aggregate of its call sites). */
export type MigrationState =
  | 'proposed'
  | 'merged_unverified'
  | 'verified'
  | 'partial'
  | 'regression'
  | 'abandoned'
  | 'unverifiable';

/** Which transitions the call-site state machine allows. */
export const CALL_SITE_TRANSITIONS: Readonly<Record<CallSiteState, readonly CallSiteState[]>> = {
  detected: ['proposed', 'abandoned', 'unverifiable'],
  proposed: ['merged_unverified', 'abandoned', 'unverifiable'],
  merged_unverified: ['verified', 'partial', 'unverifiable'],
  verified: ['regression', 'unverifiable'],
  partial: ['verified', 'regression', 'unverifiable'],
  regression: ['verified', 'unverifiable'],
  abandoned: ['proposed', 'unverifiable'],
  unverifiable: ['verified', 'partial', 'regression', 'abandoned', 'unverifiable'],
};

/** Whether the state machine allows `from -> to`. Staying put is always allowed. */
export function canTransitionCallSite(from: CallSiteState, to: CallSiteState): boolean {
  return from === to || CALL_SITE_TRANSITIONS[from].includes(to);
}

/**
 * Derive the migration state from its call sites.
 *
 * Precedence:
 *  1. any regression -> regression (a verified fix came back);
 *  2. every possibly-affected site abandoned -> abandoned;
 *  3. any site still proposed -> proposed;
 *  4. any site merged but not checked yet -> merged_unverified;
 *  5. every site verified -> verified;
 *  6. nothing verified and something unverifiable -> unverifiable;
 *  7. otherwise -> partial (some verified, some still present or unverifiable).
 */
export function deriveMigrationState(siteStates: readonly CallSiteState[]): MigrationState {
  const active = siteStates.filter(siteState => siteState !== 'detected');
  if (active.length === 0) {
    return 'proposed';
  }
  if (active.some(siteState => siteState === 'regression')) {
    return 'regression';
  }
  if (active.every(siteState => siteState === 'abandoned')) {
    return 'abandoned';
  }
  if (active.some(siteState => siteState === 'proposed')) {
    return 'proposed';
  }
  if (active.some(siteState => siteState === 'merged_unverified')) {
    return 'merged_unverified';
  }
  const verified = active.filter(siteState => siteState === 'verified').length;
  if (verified === active.length) {
    return 'verified';
  }
  if (verified === 0 && active.some(siteState => siteState === 'unverifiable')) {
    return 'unverifiable';
  }
  return 'partial';
}

/** States in which a migration is closed (no more work is expected). */
export const CLOSED_MIGRATION_STATES: readonly MigrationState[] = ['verified', 'abandoned'];
