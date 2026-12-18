import { describe, expect, it } from '@jest/globals';

import { canTransitionCallSite, deriveMigrationState, type CallSiteState } from '../state';

describe('canTransitionCallSite', () => {
  it('allows the forward path and rejects skipping verification', () => {
    expect(canTransitionCallSite('detected', 'proposed')).toBe(true);
    expect(canTransitionCallSite('proposed', 'merged_unverified')).toBe(true);
    expect(canTransitionCallSite('merged_unverified', 'verified')).toBe(true);
    expect(canTransitionCallSite('proposed', 'verified')).toBe(false);
    expect(canTransitionCallSite('verified', 'proposed')).toBe(false);
  });

  it('allows regression and recovery', () => {
    expect(canTransitionCallSite('verified', 'regression')).toBe(true);
    expect(canTransitionCallSite('regression', 'verified')).toBe(true);
  });

  it('treats staying in the same state as allowed', () => {
    expect(canTransitionCallSite('partial', 'partial')).toBe(true);
  });
});

describe('deriveMigrationState', () => {
  const states = (...values: CallSiteState[]): CallSiteState[] => values;

  it('is verified only when every proposed site is verified', () => {
    expect(deriveMigrationState(states('verified', 'verified'))).toBe('verified');
  });

  it('is partial when some sites are verified and some are still present', () => {
    const ten = Array.from({ length: 10 }, () => 'verified' as CallSiteState);
    expect(deriveMigrationState(states(...ten, 'partial', 'partial'))).toBe('partial');
  });

  it('is partial when a verified site is mixed with an unverifiable one', () => {
    expect(deriveMigrationState(states('verified', 'unverifiable'))).toBe('partial');
  });

  it('is unverifiable when nothing could be checked', () => {
    expect(deriveMigrationState(states('unverifiable', 'unverifiable'))).toBe('unverifiable');
  });

  it('puts regression above everything else', () => {
    expect(deriveMigrationState(states('verified', 'regression'))).toBe('regression');
  });

  it('ignores detected sites that the PR never proposed', () => {
    expect(deriveMigrationState(states('verified', 'detected'))).toBe('verified');
  });

  it('reports the in-flight states', () => {
    expect(deriveMigrationState(states('proposed', 'proposed'))).toBe('proposed');
    expect(deriveMigrationState(states('merged_unverified', 'merged_unverified'))).toBe(
      'merged_unverified',
    );
    expect(deriveMigrationState(states('abandoned', 'abandoned'))).toBe('abandoned');
  });
});
