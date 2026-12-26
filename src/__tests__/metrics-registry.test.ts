import type { AddressInfo } from 'node:net';

import { describe, expect, it } from '@jest/globals';

import { createApp } from '../health-server';
import { errorsTotal, metricsContent, register } from '../metrics';
import { metrics, register as monitoringRegister } from '../monitoring/metrics';

/** Metric family name -> HELP text, parsed from a Prometheus exposition. */
function helpText(content: string): Map<string, string> {
  const families = new Map<string, string>();
  for (const line of content.split('\n')) {
    const match = /^# HELP (\S+) (.*)$/.exec(line);
    if (match) {
      families.set(match[1], match[2]);
    }
  }
  return families;
}

describe('metrics registry', () => {
  it('shares a single registry between the core and monitoring modules', () => {
    expect(monitoringRegister).toBe(register);
  });

  it('defines ripplefix_errors_total exactly once', async () => {
    const content = await metricsContent();
    const helpLines = content
      .split('\n')
      .filter(line => line.startsWith('# HELP ripplefix_errors_total'));

    expect(helpLines).toEqual(['# HELP ripplefix_errors_total Number of errors encountered']);
    expect(content).not.toContain('Total errors by type');
  });

  it('labels ripplefix_errors_total by module only', async () => {
    errorsTotal.inc({ module: 'consumer' });
    const content = await metricsContent();
    const samples = content.split('\n').filter(line => line.startsWith('ripplefix_errors_total{'));

    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatch(/^ripplefix_errors_total\{module="consumer"\} \d+$/);
  });

  it('exposes every metric family exactly once', async () => {
    const families = [...helpText(await metricsContent()).keys()];

    expect(new Set(families).size).toBe(families.length);
  });

  it('serves one consistent metric view on /metrics and /api/metrics', async () => {
    const app = createApp();
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;

    try {
      const [core, dashboard] = await Promise.all([
        fetch('http://127.0.0.1:' + port + '/metrics').then(response => response.text()),
        fetch('http://127.0.0.1:' + port + '/api/metrics').then(response => response.text()),
      ]);

      expect(helpText(dashboard)).toEqual(helpText(core));
      expect(helpText(core).get('ripplefix_errors_total')).toBe('Number of errors encountered');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps the monitoring metrics on the shared registry', async () => {
    metrics.activeWorkflows.inc();
    const content = await metricsContent();

    expect(content).toContain('ripplefix_active_workflows');
    expect(register.getSingleMetric('ripplefix_active_workflows')).toBe(metrics.activeWorkflows);
  });
});
