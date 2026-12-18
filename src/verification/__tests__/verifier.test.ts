import { describe, expect, it } from '@jest/globals';

import { evaluateHead, evaluateMerge, type FingerprintState } from '../verifier';

const site = (fingerprint: string, state: FingerprintState['state']): FingerprintState => ({
  fingerprint,
  state,
});

describe('evaluateMerge', () => {
  it('verifies fingerprints that are gone and marks the rest partial', () => {
    const outcomes = evaluateMerge(
      [site('a', 'proposed'), site('b', 'proposed'), site('c', 'merged_unverified')],
      new Set(['b']),
    );

    expect(outcomes).toEqual([
      { fingerprint: 'a', state: 'verified' },
      { fingerprint: 'b', state: 'partial' },
      { fingerprint: 'c', state: 'verified' },
    ]);
  });

  it('ignores sites that were never part of the PR', () => {
    const outcomes = evaluateMerge([site('a', 'detected'), site('b', 'proposed')], new Set());
    expect(outcomes).toEqual([{ fingerprint: 'b', state: 'verified' }]);
  });

  it('re-checks sites whose earlier verification was unverifiable', () => {
    const outcomes = evaluateMerge([site('a', 'unverifiable')], new Set());
    expect(outcomes).toEqual([{ fingerprint: 'a', state: 'verified' }]);
  });

  it('re-checks a partial site when the merge check is re-run', () => {
    const outcomes = evaluateMerge([site('a', 'partial'), site('b', 'partial')], new Set(['a']));
    expect(outcomes).toEqual([
      { fingerprint: 'a', state: 'partial' },
      { fingerprint: 'b', state: 'verified' },
    ]);
  });
});

describe('evaluateHead', () => {
  it('flags a verified fingerprint that reappears as a regression', () => {
    const outcomes = evaluateHead([site('a', 'verified'), site('b', 'verified')], new Set(['b']));
    expect(outcomes).toEqual([
      { fingerprint: 'a', state: 'verified' },
      { fingerprint: 'b', state: 'regression' },
    ]);
  });

  it('promotes a partial site that is gone at HEAD to verified', () => {
    const outcomes = evaluateHead([site('a', 'partial'), site('b', 'partial')], new Set(['b']));
    expect(outcomes).toEqual([
      { fingerprint: 'a', state: 'verified' },
      { fingerprint: 'b', state: 'partial' },
    ]);
  });

  it('treats a merged-but-unchecked site like a partial one at HEAD', () => {
    const outcomes = evaluateHead(
      [site('a', 'merged_unverified'), site('b', 'merged_unverified')],
      new Set(['b']),
    );
    expect(outcomes).toEqual([
      { fingerprint: 'a', state: 'verified' },
      { fingerprint: 'b', state: 'partial' },
    ]);
  });

  it('keeps a regression until the fingerprint is gone again', () => {
    expect(evaluateHead([site('a', 'regression')], new Set(['a']))).toEqual([
      { fingerprint: 'a', state: 'regression' },
    ]);
    expect(evaluateHead([site('a', 'regression')], new Set())).toEqual([
      { fingerprint: 'a', state: 'verified' },
    ]);
  });
});
