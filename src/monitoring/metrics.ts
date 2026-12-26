import client from 'prom-client';

import { logger } from '../logger';
import { register } from '../metrics';

/**
 * Monitoring metrics. They register on the same registry as the core
 * counters (`src/metrics.ts`), so /metrics and /api/metrics expose one
 * consistent view of Ripplefix.
 *
 * ripplefix_errors_total is intentionally absent here: it has exactly one
 * definition, in `src/metrics.ts`, so the two endpoints can never disagree
 * about its labels or its HELP string.
 */
export const metrics = {
  apiCalls: new client.Counter({
    name: 'ripplefix_api_calls_total',
    help: 'Total API calls made by Ripplefix',
    labelNames: ['connector', 'method'],
    registers: [register],
  }),

  apiCallDuration: new client.Histogram({
    name: 'ripplefix_api_call_duration_seconds',
    help: 'Duration of API calls',
    labelNames: ['connector', 'method'],
    buckets: [0.1, 0.5, 1, 2, 5, 10, 30],
    registers: [register],
  }),

  agentActions: new client.Counter({
    name: 'ripplefix_agent_actions_total',
    help: 'Total agent actions taken',
    labelNames: ['action', 'level', 'outcome'],
    registers: [register],
  }),

  agentConfidence: new client.Histogram({
    name: 'ripplefix_agent_confidence',
    help: 'Confidence scores of agent decisions',
    buckets: [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 1],
    registers: [register],
  }),

  activeWorkflows: new client.Gauge({
    name: 'ripplefix_active_workflows',
    help: 'Number of currently active workflows',
    registers: [register],
  }),

  workflowDuration: new client.Histogram({
    name: 'ripplefix_workflow_duration_seconds',
    help: 'Duration of workflows',
    buckets: [5, 10, 30, 60, 120, 300, 600],
    registers: [register],
  }),

  autonomyLevel: new client.Gauge({
    name: 'ripplefix_autonomy_level',
    help: 'Current autonomy level (1-5)',
    registers: [register],
  }),

  manualInterventions: new client.Counter({
    name: 'ripplefix_manual_interventions_total',
    help: 'Total manual interventions required',
    labelNames: ['reason'],
    registers: [register],
  }),
};

export { register };

/** Record metrics from a workflow execution. */
export function recordWorkflowMetrics(
  workflowName: string,
  duration: number,
  status: 'success' | 'failed' | 'partial',
): void {
  metrics.activeWorkflows.dec();
  metrics.workflowDuration.observe(duration / 1000);
  logger.debug({ workflowName, duration, status }, 'Workflow metrics recorded');
}
