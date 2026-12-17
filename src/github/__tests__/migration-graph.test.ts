import { describe, expect, it } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import type { CallSite } from '../../scanner/ast-walker';
import { generateMigrationGraph } from '../migration-graph';

describe('generateMigrationGraph', () => {
  const removal: BreakingChange = {
    type: 'endpoint_removed',
    severity: 'breaking',
    path: '/v1/charges',
    message: 'Endpoint "/v1/charges" was removed.',
    confidence: 100,
  };

  const callSite = (file: string, line: number): CallSite =>
    ({
      file,
      line,
      column: 1,
      node: null,
      change: removal,
      matchText: 'charges',
      context: { surroundingCode: '', objectChain: [] },
    }) as unknown as CallSite;

  it('draws spec, change, repository and call sites', () => {
    const graph = generateMigrationGraph({
      repo: 'acme/checkout-web',
      changes: [removal],
      callSites: [callSite('src/billing.ts', 42)],
      fixedFiles: ['src/billing.ts'],
    });

    expect(graph.startsWith('graph LR')).toBe(true);
    expect(graph).toContain('SPEC["API spec"]');
    expect(graph).toContain('REPO["acme/checkout-web');
    expect(graph).toContain('C1["endpoint_removed');
    expect(graph).toContain('S1["src/billing.ts:42"]');
    expect(graph).toContain('1 call site(s)');
  });

  it('returns nothing when there is no change to draw', () => {
    expect(generateMigrationGraph({ repo: 'acme/app', changes: [], callSites: [] })).toBe('');
  });

  it('never lets untrusted text break the diagram', () => {
    const graph = generateMigrationGraph({
      repo: 'acme/"repo"|with breaks',
      changes: [{ ...removal, path: '/v1/"charges"|[x]' }],
      callSites: [],
    });

    expect(graph).not.toContain('"repo"');
    expect(graph).not.toContain('|with');
    expect(graph).not.toContain('[x]');
  });

  it('caps the call sites it draws', () => {
    const callSites = Array.from({ length: 20 }, (_value, index) =>
      callSite('src/file-' + index + '.ts', index + 1),
    );

    const graph = generateMigrationGraph({
      repo: 'acme/app',
      changes: [removal],
      callSites,
    });

    expect(graph).toContain('S9["+12 more call sites"]');
    expect(graph).not.toContain('S10');
  });

  it('marks a change without call sites in this repository', () => {
    const graph = generateMigrationGraph({
      repo: 'acme/app',
      changes: [removal],
      callSites: [],
    });

    expect(graph).toContain('no call sites here');
  });
});
