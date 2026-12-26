import client from 'prom-client';

/**
 * The single Prometheus registry for Ripplefix.
 *
 * Every metric in the codebase is registered against this one registry, so a
 * metric family has exactly one definition, one label set and one HELP
 * string. Two separate registries used to expose the same family name
 * (ripplefix_errors_total) with conflicting metadata on /metrics and
 * /api/metrics, which Prometheus rejects as an inconsistent scrape.
 *
 * New metrics belong here, or in `src/monitoring/metrics.ts` against this same
 * registry — never against a second one.
 */
export const register = new client.Registry();

// Jest sets NODE_ENV=test; skip the default process metrics there so the
// exposition stays deterministic across test runs.
if (process.env.NODE_ENV !== 'test') {
  client.collectDefaultMetrics({ register });
}

/**
 * Core counters (dropped contract: prsOpened, errorsTotal, fixAttempts).
 */
export const prsOpened = new client.Counter({
  name: 'ripplefix_prs_opened_total',
  help: 'Number of PRs opened by Ripplefix',
  labelNames: ['repo', 'status'],
  registers: [register],
});

/**
 * The single ripplefix_errors_total definition. It used to exist twice with
 * different label sets (module here, module+type in the monitoring
 * registry); the monitoring copy had no call sites and has been removed.
 */
export const errorsTotal = new client.Counter({
  name: 'ripplefix_errors_total',
  help: 'Number of errors encountered',
  labelNames: ['module'],
  registers: [register],
});

export const fixAttempts = new client.Counter({
  name: 'ripplefix_fix_attempts_total',
  help: 'Fix attempts by result (deterministic, llm_success, llm_low_confidence, llm_failed, manual_required, failed)',
  labelNames: ['result'],
  registers: [register],
});

export const scansTotal = new client.Counter({
  name: 'ripplefix_scans_total',
  help: 'Number of scans executed',
  registers: [register],
});

/**
 * The executive layer as metrics. The two counters track an ESTIMATE of the
 * engineering time and cost a migration avoids - realised only when the pull
 * requests merge - so the HELP string says so and nobody reads them as money
 * already saved.
 */
/** The stages of the migration funnel. `verified` is the only stage that may be presented as a result. */
export type MigrationFunnelStage = 'proposed' | 'merged' | 'verified';

/**
 * The migration funnel as cumulative attainment: a migration increments
 * `proposed` when its PR opens, `merged` when the PR merges and `verified`
 * when the post-merge re-scan confirms every proposed fingerprint is gone.
 * Verified is the headline; proposed and merged are funnel stages.
 */
export const migrationTaxHours = new client.Counter({
  name: 'ripplefix_migration_tax_hours_total',
  help: 'Estimated engineering hours by migration funnel stage (cumulative attainment; verified means re-scanned after merge)',
  labelNames: ['state'],
  registers: [register],
});

export const migrationTaxCost = new client.Counter({
  name: 'ripplefix_migration_tax_cost_total',
  help: 'Estimated engineering cost by migration funnel stage (cumulative attainment; realised only when verified)',
  labelNames: ['state', 'currency'],
  registers: [register],
});

/**
 * Migrations currently in each lifecycle state, derived from the database.
 * A gauge (not a counter) because a regression moves a migration OUT of
 * verified - and a counter cannot go down.
 */
export const migrationFunnelCount = new client.Gauge({
  name: 'ripplefix_migration_funnel_count',
  help: 'Migrations currently in each lifecycle state (from the database)',
  labelNames: ['state'],
  registers: [register],
});

/** Estimated engineering hours currently in each lifecycle state (from the database). */
export const migrationFunnelHours = new client.Gauge({
  name: 'ripplefix_migration_funnel_hours',
  help: 'Estimated engineering hours currently in each lifecycle state (from the database)',
  labelNames: ['state'],
  registers: [register],
});

/** The last run's migration risk score, stamped on each affected consumer repository (0-100). */
export const migrationRiskScore = new client.Gauge({
  name: 'ripplefix_migration_risk_score',
  help: 'Migration risk score of the last run that touched the consumer repository (0-100, run-level score)',
  labelNames: ['repo'],
  registers: [register],
});

/**
 * Observation health of tracked migrations per repository. Kept separate from
 * the migration state: `stale` and `unreachable` mean Ripplefix could not look,
 * not that the migration regressed. A transient failure moves this gauge -
 * never the funnel gauge, the migration state or the tracking Issue.
 */
export const verificationObservationHealth = new client.Gauge({
  name: 'ripplefix_verification_observation_health',
  help: 'Tracked migrations by observation health (fresh: < 2 consecutive failures, stale: 2-4, unreachable: >= 5 or definitive access loss)',
  labelNames: ['repo', 'state'],
  registers: [register],
});

/** Unix timestamp of the last successful verification scan of the repository. */
export const verificationLastSuccess = new client.Gauge({
  name: 'ripplefix_verification_last_success_timestamp_seconds',
  help: 'Unix timestamp of the last successful verification scan of the repository',
  labelNames: ['repo'],
  registers: [register],
});

/** Prometheus text exposition of all registered metrics. */
export async function metricsContent(): Promise<string> {
  const content = await register.metrics();
  return content;
}
