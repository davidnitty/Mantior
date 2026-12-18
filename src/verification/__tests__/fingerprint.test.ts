import { describe, expect, it } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import type { CallSite } from '../../scanner/ast-walker';
import {
  changeIdentity,
  changeTarget,
  classifyChange,
  fingerprintCallSite,
  fingerprintOf,
  normalizeFilePath,
} from '../fingerprint';

const removal: BreakingChange = {
  type: 'endpoint_removed',
  severity: 'breaking',
  path: '/v1/charges',
  message: 'Endpoint "/v1/charges" was removed.',
  confidence: 100,
};

const graphqlChange: BreakingChange = {
  type: 'field_removed',
  severity: 'breaking',
  schema: 'User',
  property: 'email',
  message: 'Field User.email was removed.',
  confidence: 100,
};

const sdkChange: BreakingChange = {
  type: 'property_renamed',
  severity: 'breaking',
  property: 'body.amount',
  newProperty: 'body.amount_cents',
  message: 'Property body.amount was renamed.',
  confidence: 95,
};

function site(overrides: Partial<CallSite> & { change?: BreakingChange } = {}): CallSite {
  const change = overrides.change ?? removal;
  return {
    file: '/tmp/checkout-a/src/billing.ts',
    line: 42,
    column: 1,
    node: null,
    change,
    matchText: 'charges',
    context: {
      surroundingCode: '',
      parentFunction: 'createCharge',
      objectChain: ['api', 'charges'],
    },
    ...overrides,
  } as unknown as CallSite;
}

describe('normalizeFilePath', () => {
  it('relativizes an absolute path and uses POSIX separators', () => {
    expect(normalizeFilePath('/tmp/checkout-a', '/tmp/checkout-a/src/billing.ts')).toBe(
      'src/billing.ts',
    );
  });

  it('strips a leading ./ from relative paths', () => {
    expect(normalizeFilePath('/tmp/checkout-a', './src/billing.ts')).toBe('src/billing.ts');
  });
});

describe('fingerprintCallSite', () => {
  it('does not change when only the line moves', () => {
    const first = fingerprintCallSite({
      repo: 'acme/checkout-web',
      repoRoot: '/tmp/checkout-a',
      site: site({ line: 42 }),
    });
    const second = fingerprintCallSite({
      repo: 'acme/checkout-web',
      repoRoot: '/tmp/checkout-a',
      site: site({ line: 410 }),
    });

    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it('does not depend on where the repository was cloned', () => {
    const first = fingerprintCallSite({
      repo: 'acme/checkout-web',
      repoRoot: '/tmp/checkout-a',
      site: site({ file: '/tmp/checkout-a/src/billing.ts' }),
    });
    const second = fingerprintCallSite({
      repo: 'acme/checkout-web',
      repoRoot: '/tmp/checkout-b',
      site: site({ file: '/tmp/checkout-b/src/billing.ts' }),
    });

    expect(first.fingerprint).toBe(second.fingerprint);
  });

  it('changes when the file, the symbol or the change changes', () => {
    const base = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site(),
    }).fingerprint;
    const otherFile = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site({ file: '/tmp/a/src/other.ts' }),
    }).fingerprint;
    const otherSymbol = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site({
        context: { surroundingCode: '', parentFunction: 'refundCharge', objectChain: [] },
      }),
    }).fingerprint;
    const otherChange = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site({ change: { ...removal, type: 'endpoint_renamed' } }),
    }).fingerprint;

    expect(otherFile).not.toBe(base);
    expect(otherSymbol).not.toBe(base);
    expect(otherChange).not.toBe(base);
  });

  it('keeps two changes on the same target from collapsing', () => {
    const first = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site({ change: { ...removal, type: 'endpoint_removed' } }),
    }).fingerprint;
    const second = fingerprintCallSite({
      repo: 'acme/web',
      repoRoot: '/tmp/a',
      site: site({ change: { ...removal, type: 'endpoint_renamed' } }),
    }).fingerprint;

    expect(first).not.toBe(second);
  });
});

describe('change classification', () => {
  it('classifies REST endpoints, GraphQL fields and SDK properties', () => {
    expect(classifyChange(removal)).toBe('http_call');
    expect(classifyChange(graphqlChange)).toBe('graphql_selection');
    expect(classifyChange(sdkChange)).toBe('sdk_method');
  });

  it('derives a readable target for each kind', () => {
    expect(changeTarget(removal)).toBe('/v1/charges');
    expect(changeTarget(graphqlChange)).toBe('User.email');
    expect(changeTarget(sdkChange)).toBe('body.amount');
  });

  it('builds a change identity independent of the call site', () => {
    expect(changeIdentity(removal)).toContain('endpoint_removed');
    expect(changeIdentity(removal)).toContain('/v1/charges');
    expect(
      fingerprintOf({
        repo: 'a/b',
        filePath: 'x.ts',
        kind: 'http_call',
        target: '/v1/charges',
        change: changeIdentity(removal),
      }),
    ).toHaveLength(64);
  });
});
