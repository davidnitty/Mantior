import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import { metricsContent } from '../../metrics';
import type { PlatformClient, RepoRef } from '../../platforms/platform';
import type { CallSite } from '../../scanner/ast-walker';
import { MantiorDatabase } from '../../state/database';
import { MigrationService, type RecordProposalResult } from '../service';

function baseChange(): BreakingChange {
  return {
    type: 'endpoint_removed',
    severity: 'breaking',
    path: '/v1/customers',
    message: 'GET /v1/customers was removed',
    confidence: 100,
  };
}

function siteAt(
  root: string,
  relPath: string,
  line: number,
  change: BreakingChange,
  parentFunction: string,
): CallSite {
  return {
    file: root + '/' + relPath,
    line,
    column: 0,
    node: null,
    change,
    matchText: '',
    context: { surroundingCode: '', parentFunction, objectChain: [] },
  };
}

function twoSites(root: string, change: BreakingChange): CallSite[] {
  return [
    siteAt(root, 'src/a.ts', 10, change, 'listCustomers'),
    siteAt(root, 'src/b.ts', 20, change, 'getCustomer'),
  ];
}

function makeClient(): {
  client: PlatformClient;
  state: {
    createdIssues: Array<{ number: number; title: string; body: string }>;
    comments: Array<{ number: number; body: string }>;
    issueStates: Array<{ number: number; state: 'open' | 'closed' }>;
    pullRequests: Map<number, { mergeSha?: string; headSha?: string }>;
    failCreateIssue: boolean;
  };
} {
  const state = {
    createdIssues: [] as Array<{ number: number; title: string; body: string }>,
    comments: [] as Array<{ number: number; body: string }>,
    issueStates: [] as Array<{ number: number; state: 'open' | 'closed' }>,
    pullRequests: new Map<number, { mergeSha?: string; headSha?: string }>(),
    failCreateIssue: false,
  };
  let nextIssue = 100;
  const client: PlatformClient = {
    platform: 'github',
    getAuthenticatedUser: async () => 'mantior-bot',
    canPushDirectly: async () => true,
    ensureFork: async () => 'mantior-bot',
    authenticatedRemoteUrl: (ref: RepoRef) =>
      'https://x-access-token:secret@github.com/' + ref.fullPath + '.git',
    openPullRequest: async () => ({ number: 1, url: 'https://example.test/pr/1' }),
    listOpenPullRequests: async () => [],
    getPullRequest: async (_ref, number) => {
      const pr = state.pullRequests.get(number);
      if (pr === undefined) {
        throw new Error('pull request not found');
      }
      return {
        number,
        url: 'https://example.test/pr/' + String(number),
        state: 'merged',
        merged: true,
        mergeSha: pr.mergeSha,
        headSha: pr.headSha,
      };
    },
    setPullRequestState: async () => undefined,
    addLabels: async () => undefined,
    requestReviewers: async () => undefined,
    createBranch: async () => undefined,
    deleteBranch: async () => undefined,
    waitForCI: async () => 'unsupported',
    createIssue: async input => {
      if (state.failCreateIssue) {
        throw new Error('Issues are disabled for this repository');
      }
      const number = nextIssue;
      nextIssue += 1;
      state.createdIssues.push({ number, title: input.title, body: input.body });
      return { number, url: 'https://github.com/acme/web/issues/' + String(number), state: 'open' };
    },
    commentOnIssue: async (_ref, number, body) => {
      state.comments.push({ number, body });
    },
    setIssueState: async (_ref, number, issueState) => {
      state.issueStates.push({ number, state: issueState });
    },
  };
  return { client, state };
}

interface Harness {
  service: MigrationService;
  client: ReturnType<typeof makeClient>;
  calls: { cloneAt: string[]; cloneUrls: string[]; cleanup: number };
  flags: { failCloneAt: boolean; failClone: boolean; scan: (dir: string) => CallSite[] };
}

const CLONE_ROOT = '/tmp/mantior-clone';
const HEAD_SHA = 'head-sha-1111111111';

function createHarness(
  db: MantiorDatabase,
  options: { clientFor?: () => PlatformClient } = {},
): Harness {
  const client = makeClient();
  const calls = { cloneAt: [] as string[], cloneUrls: [] as string[], cleanup: 0 };
  const flags: Harness['flags'] = {
    failCloneAt: false,
    failClone: false,
    scan: () => [],
  };
  const service = new MigrationService({
    db,
    cloner: {
      clone: async (url: string) => {
        calls.cloneUrls.push(url);
        if (flags.failClone) {
          throw new Error('clone failed');
        }
        return CLONE_ROOT;
      },
      cloneAt: async (url: string, sha: string) => {
        calls.cloneUrls.push(url);
        calls.cloneAt.push(sha);
        if (flags.failCloneAt) {
          throw new Error('clone failed at merge commit');
        }
        return CLONE_ROOT;
      },
      cleanup: async () => {
        calls.cleanup += 1;
      },
      headSha: async () => HEAD_SHA,
    },
    walker: {
      findCallSites: async (dir: string) => flags.scan(dir),
    },
    clientFor: options.clientFor ?? (() => client.client),
    now: () => new Date('2026-03-01T12:00:00.000Z'),
  });
  return { service, client, calls, flags };
}

async function propose(
  h: Harness,
  slug: string,
  options: {
    prNumber?: number;
    repoRoot?: string;
    callSites: CallSite[];
    fixedFiles?: string[];
    changes?: BreakingChange[];
    issueTracking?: boolean;
  },
): Promise<RecordProposalResult> {
  const prNumber = options.prNumber ?? 7;
  return h.service.recordProposal({
    repo: 'https://github.com/' + slug,
    repoSlug: slug,
    platform: 'github',
    language: 'typescript',
    protocol: 'rest',
    prNumber,
    prUrl: 'https://github.com/' + slug + '/pull/' + String(prNumber),
    branch: 'mantior/fix',
    baseBranch: 'main',
    repoRoot: options.repoRoot ?? '/repo',
    changes: options.changes ?? [baseChange()],
    callSites: options.callSites,
    fixedFiles: options.fixedFiles ?? ['src/a.ts', 'src/b.ts'],
    apiName: 'Acme API',
    estimatedHours: 4,
    estimatedCost: 400,
    currency: 'USD',
    security: {},
    issueTracking: options.issueTracking,
  });
}

async function metricValue(name: string, label: string): Promise<number> {
  const content = await metricsContent();
  const prefix = name + '{' + label + '}';
  const line = content.split('\n').find(entry => entry.startsWith(prefix));
  return line === undefined ? 0 : Number(line.split(' ').pop());
}

describe('MigrationService', () => {
  let testDir: string;
  let db: MantiorDatabase;

  beforeAll(() => {
    testDir = mkdtempSync(join(tmpdir(), 'mantior-migrations-'));
    db = MantiorDatabase.getInstance(join(testDir, 'test.db'));
  });

  afterAll(() => {
    db.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('records the migration intent, fingerprints the sites and opens one tracking Issue', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const before = await metricValue('mantior_migration_tax_hours_total', 'state="proposed"');

    const result = await propose(h, 'acme/web-record', {
      callSites: twoSites('/repo', change),
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });

    expect(result.created).toBe(true);
    expect(result.sites).toBe(2);
    expect(result.proposed).toBe(1);
    expect(result.issueUrl).toContain('/issues/100');

    const migration = db.getMigrationByPr('acme/web-record', 7);
    expect(migration?.state).toBe('proposed');
    expect(migration?.issue_number).toBe(100);
    expect(migration?.estimated_hours).toBe(4);

    const stored = db.getMigrationSites(result.migrationId);
    expect(stored.map(site => [site.file_path, site.state])).toEqual([
      ['src/a.ts', 'proposed'],
      ['src/b.ts', 'detected'],
    ]);
    expect(stored[0]?.line).toBe(10);

    expect(h.client.state.createdIssues).toHaveLength(1);
    expect(h.client.state.createdIssues[0]?.title).toContain('Acme API');
    const body = h.client.state.createdIssues[0]?.body ?? '';
    expect(body).toContain('https://github.com/acme/web-record/pull/7');
    expect(body).toContain('src/a.ts');
    expect(body).not.toContain('src/b.ts');

    const after = await metricValue('mantior_migration_tax_hours_total', 'state="proposed"');
    expect(after - before).toBe(4);
  });

  it('is idempotent per pull request: no duplicate rows, Issues or counters', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const first = await propose(h, 'acme/web-idempotent', {
      callSites: twoSites('/repo', change),
      changes: [change],
    });
    const hours = await metricValue('mantior_migration_tax_hours_total', 'state="proposed"');

    const second = await propose(h, 'acme/web-idempotent', {
      callSites: twoSites('/repo', change),
      changes: [change],
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.migrationId).toBe(first.migrationId);
    expect(h.client.state.createdIssues).toHaveLength(1);
    expect(db.getMigrationSites(first.migrationId)).toHaveLength(2);
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="proposed"')).toBe(hours);
  });

  it('collapses duplicate fingerprints and keeps the strongest state', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const result = await propose(h, 'acme/web-dedupe', {
      callSites: [
        siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers'),
        siteAt('/repo', 'src/a.ts', 40, change, 'listCustomers'),
      ],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });

    expect(result.sites).toBe(1);
    expect(result.proposed).toBe(1);
    const stored = db.getMigrationSites(result.migrationId);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.state).toBe('proposed');
    expect(stored[0]?.line).toBe(10);
  });

  it('only proposes sites whose file was changed AND whose breaking change is in the PR', async () => {
    const h = createHarness(db);
    const changeA = baseChange();
    const changeB: BreakingChange = {
      type: 'endpoint_renamed',
      severity: 'breaking',
      path: '/v1/orders',
      oldValue: '/v1/orders',
      newValue: '/v1/order',
      message: 'GET /v1/orders was renamed to /v1/order',
      confidence: 100,
    };
    const result = await propose(h, 'acme/web-two-changes', {
      callSites: [
        siteAt('/repo', 'src/a.ts', 10, changeA, 'listCustomers'),
        siteAt('/repo', 'src/a.ts', 30, changeB, 'listOrders'),
      ],
      fixedFiles: ['src/a.ts'],
      changes: [changeA],
    });

    expect(result.sites).toBe(2);
    expect(result.proposed).toBe(1);
    const stored = db.getMigrationSites(result.migrationId);
    const byTarget = new Map(stored.map(site => [site.target, site.state]));
    expect(byTarget.get('/v1/customers')).toBe('proposed');
    expect(byTarget.get('/v1/orders')).toBe('detected');
  });

  it('resumes a migration left at merged_unverified after a crash without double-counting merged', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const proposedResult = await propose(h, 'acme/web-resume', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    const mergedBefore = await metricValue('mantior_migration_tax_hours_total', 'state="merged"');
    db.updateMigration(proposedResult.migrationId, {
      state: 'merged_unverified',
      merged_at: '2026-03-01T00:00:00.000Z',
      merge_sha: 'merge-sha-r',
    });
    const site = db.getMigrationSites(proposedResult.migrationId)[0];
    if (site !== undefined) {
      db.updateMigrationSite(site.id, { state: 'merged_unverified' });
    }
    h.flags.scan = () => [];

    const report = await h.service.verifyMerged('acme/web-resume', 7, 'merge-sha-r');

    expect(report?.state).toBe('verified');
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="merged"')).toBe(
      mergedBefore,
    );
  });

  it('verifies a merged migration at the merge commit and closes the Issue', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-verified', {
      callSites: twoSites('/repo', change),
      changes: [change],
    });
    const mergedBefore = await metricValue('mantior_migration_tax_hours_total', 'state="merged"');
    const verifiedBefore = await metricValue(
      'mantior_migration_tax_hours_total',
      'state="verified"',
    );
    h.flags.scan = () => [];

    const report = await h.service.verifyMerged('acme/web-verified', 7, 'merge-sha-1');

    expect(report?.state).toBe('verified');
    expect(report?.verified).toBe(2);
    expect(report?.partial).toBe(0);
    expect(report?.remaining).toEqual([]);
    expect(h.calls.cloneAt).toEqual(['merge-sha-1']);
    expect(h.calls.cloneUrls[0]).toContain('x-access-token');
    expect(h.calls.cleanup).toBe(1);

    const migration = db.getMigrationByPr('acme/web-verified', 7);
    expect(migration?.state).toBe('verified');
    expect(migration?.merge_sha).toBe('merge-sha-1');
    expect(migration?.last_checked_sha).toBe('merge-sha-1');
    expect(migration?.verified_at).toBe('2026-03-01T12:00:00.000Z');
    expect(migration?.merged_at).toBe('2026-03-01T12:00:00.000Z');

    expect(h.client.state.comments).toHaveLength(1);
    expect(h.client.state.comments[0]?.body).toContain('Verified');
    expect(h.client.state.comments[0]?.body).toContain('merge-sha-1');
    expect(h.client.state.issueStates).toContainEqual({ number: 100, state: 'closed' });

    expect(
      (await metricValue('mantior_migration_tax_hours_total', 'state="merged"')) - mergedBefore,
    ).toBe(4);
    expect(
      (await metricValue('mantior_migration_tax_hours_total', 'state="verified"')) - verifiedBefore,
    ).toBe(4);
  });

  it('reports partial when a call site is still present after merge and keeps the Issue open', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-partial', {
      callSites: twoSites('/repo', change),
      changes: [change],
    });
    const verifiedBefore = await metricValue(
      'mantior_migration_tax_hours_total',
      'state="verified"',
    );
    h.flags.scan = dir => [siteAt(dir, 'src/b.ts', 20, change, 'getCustomer')];

    const report = await h.service.verifyMerged('acme/web-partial', 7, 'merge-sha-2');

    expect(report?.state).toBe('partial');
    expect(report?.verified).toBe(1);
    expect(report?.partial).toBe(1);
    expect(report?.remaining.map(site => site.filePath)).toEqual(['src/b.ts']);

    const migration = db.getMigrationByPr('acme/web-partial', 7);
    expect(migration?.state).toBe('partial');
    expect(migration?.detail).toContain('1 of 2');

    const comment = h.client.state.comments[0]?.body ?? '';
    expect(comment).toContain('Partial');
    expect(comment).toContain('src/b.ts');
    expect(h.client.state.issueStates).toContainEqual({ number: 100, state: 'open' });
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="verified"')).toBe(
      verifiedBefore,
    );
  });

  it('does not fake verified when a call site only moved to another line', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-moved', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.flags.scan = dir => [siteAt(dir, 'src/a.ts', 137, change, 'listCustomers')];

    const report = await h.service.verifyMerged('acme/web-moved', 7, 'merge-sha-3');

    expect(report?.state).toBe('partial');
    expect(report?.partial).toBe(1);
    expect(report?.verified).toBe(0);
  });

  it('is unverifiable when the merged commit cannot be cloned', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-unverifiable', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    const verifiedBefore = await metricValue(
      'mantior_migration_tax_hours_total',
      'state="verified"',
    );
    h.flags.failCloneAt = true;

    const report = await h.service.verifyMerged('acme/web-unverifiable', 7, 'merge-sha-dead');

    expect(report?.state).toBe('unverifiable');
    expect(report?.unverifiable).toBe(1);
    expect(report?.verified).toBe(0);
    expect(report?.detail).toContain('could not be re-scanned');

    const migration = db.getMigrationByPr('acme/web-unverifiable', 7);
    expect(migration?.state).toBe('unverifiable');
    expect(migration?.merge_sha).toBe('merge-sha-dead');

    const comment = h.client.state.comments[0]?.body ?? '';
    expect(comment).toContain('Unverifiable');
    expect(comment).toContain('Silence is not success');
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="verified"')).toBe(
      verifiedBefore,
    );
  });

  it('looks up the merge commit SHA when the webhook did not carry one', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-lookup', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.client.state.pullRequests.set(7, { mergeSha: 'looked-up-sha' });
    h.flags.scan = () => [];

    const report = await h.service.verifyMerged('acme/web-lookup', 7);

    expect(report?.state).toBe('verified');
    expect(h.calls.cloneAt).toEqual(['looked-up-sha']);
  });

  it('flags a regression at HEAD, then verifies again once the site is gone - counted once', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-head', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.flags.scan = () => [];
    await h.service.verifyMerged('acme/web-head', 7, 'merge-sha-h');
    const verifiedOnce = await metricValue('mantior_migration_tax_hours_total', 'state="verified"');

    h.flags.scan = dir => [siteAt(dir, 'src/a.ts', 55, change, 'listCustomers')];
    const regressed = await h.service.verifyHead('acme/web-head');

    expect(regressed.sha).toBe(HEAD_SHA);
    expect(regressed.migrations[0]?.state).toBe('regression');
    expect(regressed.migrations[0]?.regression).toBe(1);
    expect(db.getMigrationByPr('acme/web-head', 7)?.state).toBe('regression');
    expect(h.client.state.comments.some(item => item.body.includes('Regression'))).toBe(true);
    expect(h.client.state.issueStates).toContainEqual({ number: 100, state: 'open' });

    h.flags.scan = () => [];
    const recovered = await h.service.verifyHead('acme/web-head');

    expect(recovered.migrations[0]?.state).toBe('verified');
    expect(db.getMigrationByPr('acme/web-head', 7)?.state).toBe('verified');
    expect(h.client.state.issueStates[h.client.state.issueStates.length - 1]).toEqual({
      number: 100,
      state: 'closed',
    });
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="verified"')).toBe(
      verifiedOnce,
    );
  });

  it('promotes a partial migration to verified on a later HEAD re-check', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-promote', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.flags.scan = dir => [siteAt(dir, 'src/a.ts', 10, change, 'listCustomers')];
    const partial = await h.service.verifyMerged('acme/web-promote', 7, 'merge-sha-4');
    expect(partial?.state).toBe('partial');

    h.flags.scan = () => [];
    const promoted = await h.service.verifyHead('acme/web-promote');

    expect(promoted.migrations[0]?.state).toBe('verified');
    expect(db.getMigrationByPr('acme/web-promote', 7)?.state).toBe('verified');
  });

  it('marks a migration unverifiable when HEAD cannot be cloned: access loss is not success', async () => {
    const h = createHarness(db);
    const change = baseChange();
    await propose(h, 'acme/web-noread', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.flags.scan = () => [];
    await h.service.verifyMerged('acme/web-noread', 7, 'merge-sha-5');
    expect(db.getMigrationByPr('acme/web-noread', 7)?.state).toBe('verified');

    h.flags.failClone = true;
    const report = await h.service.verifyHead('acme/web-noread');

    expect(report.migrations[0]?.state).toBe('unverifiable');
    expect(db.getMigrationByPr('acme/web-noread', 7)?.state).toBe('unverifiable');
    expect(h.client.state.comments.some(item => item.body.includes('Unverifiable'))).toBe(true);
    const states = h.client.state.issueStates.filter(item => item.number === 100);
    expect(states[states.length - 1]?.state).toBe('open');
  });

  it('marks a closed-unmerged PR abandoned without counting merged or verified', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const result = await propose(h, 'acme/web-abandoned', {
      callSites: twoSites('/repo', change),
      changes: [change],
    });
    const mergedBefore = await metricValue('mantior_migration_tax_hours_total', 'state="merged"');
    const verifiedBefore = await metricValue(
      'mantior_migration_tax_hours_total',
      'state="verified"',
    );

    const report = await h.service.abandon('acme/web-abandoned', 7);

    expect(report?.state).toBe('abandoned');
    expect(h.calls.cloneAt).toEqual([]);
    const migration = db.getMigrationByPr('acme/web-abandoned', 7);
    expect(migration?.state).toBe('abandoned');
    expect(db.getMigrationSites(result.migrationId).every(site => site.state === 'abandoned')).toBe(
      true,
    );
    expect(h.client.state.comments.some(item => item.body.includes('Abandoned'))).toBe(true);
    expect(h.client.state.issueStates).toContainEqual({ number: 100, state: 'closed' });
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="merged"')).toBe(
      mergedBefore,
    );
    expect(await metricValue('mantior_migration_tax_hours_total', 'state="verified"')).toBe(
      verifiedBefore,
    );
  });

  it('reuses the tracking Issue for overlapping call sites and keeps it open while any PR is active', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const first = await propose(h, 'acme/web-shared', {
      prNumber: 7,
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    const second = await propose(h, 'acme/web-shared', {
      prNumber: 8,
      callSites: [siteAt('/repo', 'src/a.ts', 12, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });

    expect(h.client.state.createdIssues).toHaveLength(1);
    expect(second.issueUrl).toBe(first.issueUrl);
    expect(db.getMigrationByPr('acme/web-shared', 8)?.issue_number).toBe(100);
    expect(
      h.client.state.comments.some(item => item.number === 100 && item.body.includes('/pull/8')),
    ).toBe(true);

    h.flags.scan = () => [];
    const report = await h.service.verifyMerged('acme/web-shared', 7, 'merge-sha-6');

    expect(report?.state).toBe('verified');
    const closed = h.client.state.issueStates.filter(
      item => item.number === 100 && item.state === 'closed',
    );
    expect(closed).toHaveLength(0);
  });

  it('keeps the migration in the database when the Issue cannot be created', async () => {
    const h = createHarness(db);
    const change = baseChange();
    h.client.state.failCreateIssue = true;
    const result = await propose(h, 'acme/web-noissue', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });

    expect(result.created).toBe(true);
    expect(result.issueUrl).toBeUndefined();
    const migration = db.getMigrationByPr('acme/web-noissue', 7);
    expect(migration?.state).toBe('proposed');
    expect(migration?.issue_number).toBeUndefined();

    h.flags.scan = () => [];
    const report = await h.service.verifyMerged('acme/web-noissue', 7, 'merge-sha-7');
    expect(report?.state).toBe('verified');
    expect(h.client.state.comments).toHaveLength(0);
  });

  it('does not open an Issue when issue tracking is disabled', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const result = await propose(h, 'acme/web-notrack', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
      issueTracking: false,
    });

    expect(result.created).toBe(true);
    expect(result.issueUrl).toBeUndefined();
    expect(h.client.state.createdIssues).toHaveLength(0);
  });

  it('falls back to the plain repository URL when no platform credential is available', async () => {
    const h = createHarness(db, {
      clientFor: () => {
        throw new Error('No github token configured');
      },
    });
    const change = baseChange();
    await propose(h, 'acme/web-notoken', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    h.flags.scan = () => [];

    const report = await h.service.verifyMerged('acme/web-notoken', 7, 'merge-sha-8');

    expect(report?.state).toBe('verified');
    expect(h.calls.cloneUrls[0]).toBe('https://github.com/acme/web-notoken');
  });

  it('returns an empty result for a repository with no settled migrations', async () => {
    const h = createHarness(db);
    const result = await h.service.verifyHead('acme/unknown');
    expect(result).toEqual({ repoSlug: 'acme/unknown', migrations: [] });
  });

  it('maps merged_unverified to the merged gauge label', async () => {
    const h = createHarness(db);
    const change = baseChange();
    const result = await propose(h, 'acme/web-gauge', {
      callSites: [siteAt('/repo', 'src/a.ts', 10, change, 'listCustomers')],
      fixedFiles: ['src/a.ts'],
      changes: [change],
    });
    db.updateMigration(result.migrationId, { state: 'merged_unverified' });
    h.service.refreshFunnelMetrics();

    const content = await metricsContent();
    expect(content).toContain('mantior_migration_funnel_count{state="merged"}');
    expect(content).not.toContain('state="merged_unverified"');
  });
});
