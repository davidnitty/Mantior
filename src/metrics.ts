import client from 'prom-client';

/**
 * The single Prometheus registry for Mantior.
 *
 * Every metric in the codebase is registered against this one registry, so a
 * metric family has exactly one definition, one label set and one HELP
 * string. Two separate registries used to expose the same family name
 * (mantior_errors_total) with conflicting metadata on /metrics and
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
  name: 'mantior_prs_opened_total',
  help: 'Number of PRs opened by Mantior',
  labelNames: ['repo', 'status'],
  registers: [register],
});

/**
 * The single mantior_errors_total definition. It used to exist twice with
 * different label sets (module here, module+type in the monitoring
 * registry); the monitoring copy had no call sites and has been removed.
 */
export const errorsTotal = new client.Counter({
  name: 'mantior_errors_total',
  help: 'Number of errors encountered',
  labelNames: ['module'],
  registers: [register],
});

export const fixAttempts = new client.Counter({
  name: 'mantior_fix_attempts_total',
  help: 'Fix attempts by result (deterministic, llm_success, llm_low_confidence, llm_failed, manual_required, failed)',
  labelNames: ['result'],
  registers: [register],
});

export const scansTotal = new client.Counter({
  name: 'mantior_scans_total',
  help: 'Number of scans executed',
  registers: [register],
});

/** Prometheus text exposition of all registered metrics. */
export async function metricsContent(): Promise<string> {
  const content = await register.metrics();
  return content;
}
