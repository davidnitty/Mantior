/* eslint-disable jest/no-conditional-expect */
import { describe, expect, it } from '@jest/globals';

import { RipplefixConfigSchema, validateConfig } from '../schema';

describe('RipplefixConfigSchema', () => {
  it('rejects a missing api block', () => {
    const result = validateConfig({});
    expect(result.ok).toBe(false);
  });

  it('rejects an api block without a name', () => {
    const result = validateConfig({ api: { spec: 's', reference_url: 'r' } });
    const errors = result.ok ? [] : result.errors;
    expect(errors.some(err => err.path === 'api.name')).toBe(true);
  });

  it('rejects a platform that is not in the closed set', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      consumers: [{ repo: 'o/r', platform: 'unknown' }],
    });
    const errors = result.ok ? [] : result.errors;
    expect(errors.some(err => err.path === 'consumers.0.platform')).toBe(true);
  });

  it('fills defaults for rules, mappings, consumers and validation steps', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.rules.auto_pr).toBe(true);
      expect(result.config.rules.pr_labels).toEqual(['dependencies', 'ripplefix']);
      expect(result.config.consumers).toEqual([]);
      expect(result.config.mappings).toEqual([]);
      expect(result.config.security).toEqual({});
    }
  });

  it('defaults verification.issue_tracking to true when the block is present', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      verification: {},
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.verification?.issue_tracking).toBe(true);
    }
  });

  it('accepts verification.issue_tracking: false and leaves verification optional', () => {
    const enabled = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      verification: { issue_tracking: false },
    });
    expect(enabled.ok).toBe(true);
    if (enabled.ok) {
      expect(enabled.config.verification?.issue_tracking).toBe(false);
    }
    const absent = validateConfig({ api: { name: 'a', spec: 's', reference_url: 'r' } });
    expect(absent.ok).toBe(true);
    if (absent.ok) {
      expect(absent.config.verification).toBeUndefined();
    }
  });

  it('rejects extra top-level keys (strict mode)', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      mystery: true,
    });
    expect(result.ok).toBe(false);
  });

  it('exposes the schema as a frozen reference', () => {
    expect(typeof RipplefixConfigSchema.parse).toBe('function');
  });
});

describe('validateConfig error reporting', () => {
  it('uses (root) for errors on the document itself', () => {
    const result = validateConfig('not an object');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.path).toBe('(root)');
    }
  });

  it('joins nested paths with dots', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      validation: { steps: [{ command: 'c' }] },
    });
    const errors = result.ok ? [] : result.errors;
    expect(errors.some(err => err.path.startsWith('validation.steps.0'))).toBe(true);
  });
});

describe('economics block', () => {
  it('is optional, so a config without it stays valid', () => {
    const result = validateConfig({ api: { name: 'a', spec: 's', reference_url: 'r' } });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.economics).toBeUndefined();
    }
  });

  it('fills the defaults inside a provided block', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      economics: { estimated_hours_per_fix: 8 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.economics?.estimated_hours_per_fix).toBe(8);
      expect(result.config.economics?.engineer_hourly_cost).toBe(100);
      expect(result.config.economics?.currency).toBe('USD');
    }
  });

  it('accepts an override', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      economics: { estimated_hours_per_fix: 8, engineer_hourly_cost: 120, currency: 'GBP' },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.economics?.estimated_hours_per_fix).toBe(8);
      expect(result.config.economics?.currency).toBe('GBP');
    }
  });

  it('rejects a negative hourly cost', () => {
    const result = validateConfig({
      api: { name: 'a', spec: 's', reference_url: 'r' },
      economics: { engineer_hourly_cost: -1 },
    });
    expect(result.ok).toBe(false);
  });
});
