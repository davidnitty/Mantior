import { describe, expect, it } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import { migrationIssueBody, migrationIssueTitle, verificationComment } from '../issue-content';

const change: BreakingChange = {
  type: 'endpoint_removed',
  severity: 'breaking',
  path: '/v1/charges',
  message: 'Endpoint "/v1/charges" was removed.',
  confidence: 100,
};

describe('migration issue content', () => {
  it('titles the issue with the API and the call site count', () => {
    expect(migrationIssueTitle('Payments API', 3)).toContain('Payments API');
    expect(migrationIssueTitle('Payments API', 3)).toContain('3');
  });

  it('lists the changes, the call sites and the PR link', () => {
    const body = migrationIssueBody({
      apiName: 'Payments API',
      prUrl: 'https://github.com/acme/web/pull/7',
      changes: [change],
      sites: [{ filePath: 'src/billing.ts', target: '/v1/charges', line: 42, state: 'proposed' }],
    });

    expect(body).toContain('https://github.com/acme/web/pull/7');
    expect(body).toContain('endpoint_removed');
    expect(body).toContain('src/billing.ts:42');
    expect(body).toContain('/v1/charges');
  });
});

describe('verificationComment', () => {
  const sites = [
    { filePath: 'src/billing.ts', target: '/v1/charges', line: 42, state: 'verified' },
    {
      filePath: 'src/refund.ts',
      target: '/v1/refunds',
      line: 12,
      state: 'partial',
      detail: 'still present at merge commit',
    },
    { filePath: 'src/admin.ts', target: '/v1/admin', line: 7, state: 'regression' },
  ];

  it('says verified when every site is gone, naming the commit', () => {
    const comment = verificationComment({ state: 'verified', sha: 'abc123def4567890', sites });
    expect(comment).toContain('Verified at abc123def456');
  });

  it('lists the remaining call sites on a partial verification', () => {
    const comment = verificationComment({ state: 'partial', sha: 'abc123def4567890', sites });
    expect(comment).toContain('Partial');
    expect(comment).toContain('src/refund.ts:12');
    expect(comment).not.toContain('src/billing.ts');
  });

  it('lists the reappeared call sites on a regression', () => {
    const comment = verificationComment({ state: 'regression', sites });
    expect(comment).toContain('Regression');
    expect(comment).toContain('src/admin.ts:7');
  });

  it('says unverifiable is not success', () => {
    const comment = verificationComment({
      state: 'unverifiable',
      sha: 'abc123',
      detail: 'clone failed',
      sites: [],
    });
    expect(comment).toContain('Unverifiable');
    expect(comment).toContain('clone failed');
    expect(comment).toContain('not success');
  });
});
