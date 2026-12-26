import { describe, expect, it } from '@jest/globals';

import { metricsContent } from '../../metrics';
import { metrics, recordWorkflowMetrics } from '../metrics';

describe('monitoring metrics', () => {
  it('records a finished workflow', async () => {
    metrics.activeWorkflows.set(1);

    recordWorkflowMetrics('ripplefix-fix', 2500, 'success');

    const content = await metricsContent();
    expect(content).toMatch(/ripplefix_active_workflows 0/);
    expect(content).toMatch(/ripplefix_workflow_duration_seconds_count [1-9]\d*/);
  });

  it('publishes every monitoring metric on the shared registry', async () => {
    const content = await metricsContent();

    expect(content).toContain('ripplefix_api_calls_total');
    expect(content).toContain('ripplefix_agent_actions_total');
    expect(content).toContain('ripplefix_manual_interventions_total');
    expect(content).toContain('ripplefix_autonomy_level');
    expect(content).toContain('ripplefix_agent_confidence');
  });
});
