import { describe, expect, it } from '@jest/globals';

import { metricsContent } from '../../metrics';
import { metrics, recordWorkflowMetrics } from '../metrics';

describe('monitoring metrics', () => {
  it('records a finished workflow', async () => {
    metrics.activeWorkflows.set(1);

    recordWorkflowMetrics('mantior-fix', 2500, 'success');

    const content = await metricsContent();
    expect(content).toMatch(/mantior_active_workflows 0/);
    expect(content).toMatch(/mantior_workflow_duration_seconds_count [1-9]\d*/);
  });

  it('publishes every monitoring metric on the shared registry', async () => {
    const content = await metricsContent();

    expect(content).toContain('mantior_api_calls_total');
    expect(content).toContain('mantior_agent_actions_total');
    expect(content).toContain('mantior_manual_interventions_total');
    expect(content).toContain('mantior_autonomy_level');
    expect(content).toContain('mantior_agent_confidence');
  });
});
