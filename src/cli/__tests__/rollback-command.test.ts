import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type {
  OpenPullRequestInput,
  OpenedPullRequest,
  PlatformClient,
  PullRequestInfo,
  RepoRef,
} from '../../platforms/platform';
import { SafetyAuditLogger } from '../../safety/audit';
import { RollbackManager } from '../../safety/rollback';
import { RipplefixDatabase } from '../../state/database';
import { rollbackCommand } from '../rollback-command';

const mockGit = {
  clone: jest.fn<(...args: unknown[]) => Promise<void>>(),
  addConfig: jest.fn<(...args: unknown[]) => Promise<void>>(),
  checkoutLocalBranch: jest.fn<(...args: unknown[]) => Promise<void>>(),
  revert: jest.fn<(...args: unknown[]) => Promise<void>>(),
  addRemote: jest.fn<(...args: unknown[]) => Promise<void>>(),
  push: jest.fn<(...args: unknown[]) => Promise<void>>(),
};

jest.mock('simple-git', () => ({
  __esModule: true,
  default: jest.fn(() => mockGit),
}));

const getPullRequest = jest.fn<(r: RepoRef, n: number) => Promise<PullRequestInfo>>();
const setPullRequestState =
  jest.fn<(r: RepoRef, n: number, s: 'open' | 'closed') => Promise<void>>();
const deleteBranch = jest.fn<(r: RepoRef, b: string) => Promise<void>>();
const createBranch = jest.fn<(r: RepoRef, b: string, s: string) => Promise<void>>();
const openPullRequest = jest.fn<(input: OpenPullRequestInput) => Promise<OpenedPullRequest>>();

const client = {
  platform: 'github',
  getPullRequest,
  setPullRequestState,
  deleteBranch,
  createBranch,
  openPullRequest,
  authenticatedRemoteUrl: () => 'https://x-access-token:token@github.com/acme/web.git',
} as unknown as PlatformClient;

const clientFor = jest.fn<(r: RepoRef) => PlatformClient>(() => client);

function pullInfo(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 7,
    url: 'https://github.com/acme/web/pull/7',
    state: 'open',
    merged: false,
    mergeSha: 'merge-sha',
    headSha: 'head-sha',
    baseRef: 'main',
    headOwner: 'acme',
    headRepo: 'web',
    ...overrides,
  };
}

describe('rollbackCommand', () => {
  let testDir: string;
  let db: RipplefixDatabase;
  let manager: RollbackManager;
  let scanId: number;

  function seedScan(): number {
    return db.insertScan({
      timestamp: new Date().toISOString(),
      duration: 1,
      changes_detected: 2,
      consumers_scanned: 1,
      prs_opened: 1,
      errors_count: 0,
      status: 'success',
      config_hash: '',
    });
  }

  function seedPr(prNumber: number, repo = 'https://github.com/acme/web.git'): void {
    db.insertPR({
      scan_id: scanId,
      repo,
      pr_url: 'https://github.com/acme/web/pull/' + prNumber,
      pr_number: prNumber,
      branch: 'ripplefix/auto-fix/api-v2',
      status: 'open',
      created_at: new Date().toISOString(),
      changes: '[]',
      platform: 'github',
    });
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-rollback-cli-'));
    db = RipplefixDatabase.getInstance(join(testDir, 'test.db'));
    manager = new RollbackManager(new SafetyAuditLogger(db));
    scanId = seedScan();

    getPullRequest.mockResolvedValue(pullInfo());
    setPullRequestState.mockResolvedValue(undefined);
    deleteBranch.mockResolvedValue(undefined);
    createBranch.mockResolvedValue(undefined);
    openPullRequest.mockResolvedValue({ number: 99, url: 'https://github.com/acme/web/pull/99' });
    mockGit.clone.mockResolvedValue(undefined);
    mockGit.addConfig.mockResolvedValue(undefined);
    mockGit.checkoutLocalBranch.mockResolvedValue(undefined);
    mockGit.revert.mockResolvedValue(undefined);
    mockGit.addRemote.mockResolvedValue(undefined);
    mockGit.push.mockResolvedValue(undefined);
  });

  afterEach(() => {
    db.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('reports when there is nothing to roll back', async () => {
    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.considered).toBe(0);
    expect(report.closed).toBe(0);
    expect(report.outcomes).toHaveLength(0);
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it('inspects every pull request before changing anything', async () => {
    seedPr(7);
    seedPr(8);

    await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(getPullRequest).toHaveBeenCalledTimes(2);
    const lastInspect = Math.max(...getPullRequest.mock.invocationCallOrder);
    const firstChange = Math.min(...setPullRequestState.mock.invocationCallOrder);
    expect(lastInspect).toBeLessThan(firstChange);
  });

  it('closes an open pull request', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.closed).toBe(1);
    expect(report.failed).toBe(0);
    expect(setPullRequestState).toHaveBeenCalledTimes(1);
    expect(setPullRequestState.mock.calls[0][1]).toBe(7);
  });

  it('opens a compensating pull request for a merged migration', async () => {
    seedPr(7);
    getPullRequest.mockResolvedValue(pullInfo({ state: 'merged', merged: true, number: 7 }));

    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.reverted).toBe(1);
    expect(report.closed).toBe(0);
    expect(mockGit.revert).toHaveBeenCalledWith('merge-sha', { '-m': '1', '--no-edit': null });
    expect(openPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ headBranch: 'ripplefix/revert/pr-7', baseBranch: 'main' }),
    );
  });

  it('skips a pull request that was closed without merging', async () => {
    seedPr(7);
    getPullRequest.mockResolvedValue(pullInfo({ state: 'closed', merged: false }));

    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.skipped).toBe(1);
    expect(setPullRequestState).not.toHaveBeenCalled();
    expect(openPullRequest).not.toHaveBeenCalled();
  });

  it('changes nothing in a dry run', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true, dryRun: true }, { db, clientFor, manager });

    expect(report.dryRun).toBe(true);
    expect(report.considered).toBe(1);
    expect(setPullRequestState).not.toHaveBeenCalled();
    expect(openPullRequest).not.toHaveBeenCalled();
  });

  it('rolls back a single pull request', async () => {
    seedPr(7);
    seedPr(8);

    const report = await rollbackCommand({ json: true, pr: '8' }, { db, clientFor, manager });

    expect(report.considered).toBe(1);
    expect(setPullRequestState.mock.calls[0][1]).toBe(8);
  });

  it('filters by repository', async () => {
    seedPr(7, 'https://github.com/acme/web.git');
    seedPr(8, 'https://github.com/other/service.git');

    const report = await rollbackCommand({ json: true, repo: 'other' }, { db, clientFor, manager });

    expect(report.considered).toBe(1);
    expect(setPullRequestState.mock.calls[0][1]).toBe(8);
  });

  it('rolls back the pull requests of a chosen scan', async () => {
    const otherScan = seedScan();
    db.insertPR({
      scan_id: otherScan,
      repo: 'https://github.com/acme/web.git',
      pr_url: 'https://github.com/acme/web/pull/9',
      pr_number: 9,
      branch: 'ripplefix/auto-fix/api-v3',
      status: 'open',
      created_at: new Date().toISOString(),
      changes: '[]',
      platform: 'github',
    });
    seedPr(7);

    const report = await rollbackCommand(
      { json: true, scan: String(otherScan) },
      { db, clientFor, manager },
    );

    expect(report.considered).toBe(1);
    expect(report.scanId).toBe(otherScan);
    expect(setPullRequestState.mock.calls[0][1]).toBe(9);
  });

  it('reports the scan it rolled back', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.scanId).toBe(scanId);
  });

  it('unwinds the steps that succeeded when one of them fails', async () => {
    seedPr(7);
    seedPr(8);
    setPullRequestState.mockImplementation(async (r: RepoRef, n: number) => {
      if (n === 8) {
        throw new Error('GitHub is unreachable');
      }
    });

    const report = await rollbackCommand({ json: true }, { db, clientFor, manager });

    expect(report.failed).toBe(1);
    expect(setPullRequestState).toHaveBeenCalledWith(expect.anything(), 7, 'open');
    expect(createBranch).toHaveBeenCalledTimes(1);
    expect(report.closed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.outcomes[0].undone).toBe(true);
    expect(report.outcomes[0].detail).toContain('undone');
  });
});
