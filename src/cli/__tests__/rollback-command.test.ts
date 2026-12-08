import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { AuditLogger } from '../../audit/logger';
import type { PRReverter, RollbackOutcome, RollbackTarget } from '../../github/pr-reverter';
import { RollbackManager } from '../../safety/rollback';
import { MantiorDatabase } from '../../state/database';
import { rollbackCommand } from '../rollback-command';

interface InspectResult {
  action: 'closed' | 'reverted' | 'skipped';
  detail: string;
  state: string;
  merged: boolean;
  mergeSha?: string;
  baseRef?: string;
  headOwner?: string;
  headRepo?: string;
  headSha?: string;
}

const inspect = jest.fn<(target: RollbackTarget) => Promise<InspectResult>>();
const close =
  jest.fn<(target: RollbackTarget, owner: string, repo: string) => Promise<RollbackOutcome>>();
const reopen = jest.fn<(target: RollbackTarget, owner: string, repo: string) => Promise<void>>();
const restoreBranch =
  jest.fn<(owner: string, repo: string, branch: string, sha: string) => Promise<void>>();
const closeCompensating =
  jest.fn<(owner: string, repo: string, prNumber: number, branch: string) => Promise<void>>();
const revert =
  jest.fn<
    (
      target: RollbackTarget,
      owner: string,
      repo: string,
      mergeSha: string,
      baseRef: string,
      headOwner: string,
      headRepo: string,
    ) => Promise<RollbackOutcome>
  >();

const reverter = {
  inspect,
  close,
  reopen,
  restoreBranch,
  closeCompensating,
  revert,
} as unknown as PRReverter;

describe('rollbackCommand', () => {
  let testDir: string;
  let db: MantiorDatabase;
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
      branch: 'mantior/auto-fix/api-v2',
      status: 'open',
      created_at: new Date().toISOString(),
      changes: '[]',
    });
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'mantior-rollback-cli-'));
    db = MantiorDatabase.getInstance(join(testDir, 'test.db'));
    manager = new RollbackManager(new AuditLogger(db));
    scanId = seedScan();

    inspect.mockResolvedValue({
      action: 'closed',
      detail: 'Pull request is open; closing it and deleting the branch',
      state: 'open',
      merged: false,
      baseRef: 'main',
      headOwner: 'acme',
      headRepo: 'web',
      headSha: 'head-sha',
    });
    close.mockImplementation(async (target: RollbackTarget) => ({
      repo: target.repo,
      prNumber: target.prNumber,
      prUrl: target.prUrl,
      action: 'closed',
      detail: 'Pull request closed',
    }));
    reopen.mockResolvedValue(undefined);
    restoreBranch.mockResolvedValue(undefined);
    closeCompensating.mockResolvedValue(undefined);
    revert.mockImplementation(async (target: RollbackTarget) => ({
      repo: target.repo,
      prNumber: target.prNumber,
      prUrl: target.prUrl,
      action: 'reverted',
      detail: 'Compensating pull request opened',
      compensatingPrUrl: 'https://github.com/acme/web/pull/99',
    }));
  });

  afterEach(() => {
    db.close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('reports when there is nothing to roll back', async () => {
    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.considered).toBe(0);
    expect(report.closed).toBe(0);
    expect(report.outcomes).toHaveLength(0);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('inspects every pull request before changing anything', async () => {
    seedPr(7);
    seedPr(8);

    await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(inspect).toHaveBeenCalledTimes(2);
    const lastInspect = Math.max(...inspect.mock.invocationCallOrder);
    const firstClose = Math.min(...close.mock.invocationCallOrder);
    expect(lastInspect).toBeLessThan(firstClose);
  });

  it('closes an open pull request', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.closed).toBe(1);
    expect(report.failed).toBe(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.calls[0][0].prNumber).toBe(7);
  });

  it('opens a compensating pull request for a merged migration', async () => {
    seedPr(7);
    inspect.mockResolvedValue({
      action: 'reverted',
      detail: 'Pull request was merged; opening a compensating pull request',
      state: 'closed',
      merged: true,
      mergeSha: 'merge-sha',
      baseRef: 'main',
      headOwner: 'acme',
      headRepo: 'web',
    });

    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.reverted).toBe(1);
    expect(report.closed).toBe(0);
    expect(revert).toHaveBeenCalledWith(
      expect.objectContaining({ prNumber: 7 }),
      'acme',
      'web',
      'merge-sha',
      'main',
      'acme',
      'web',
    );
  });

  it('skips a pull request that was closed without merging', async () => {
    seedPr(7);
    inspect.mockResolvedValue({
      action: 'skipped',
      detail: 'Pull request is closed and was never merged; nothing to undo',
      state: 'closed',
      merged: false,
    });

    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.skipped).toBe(1);
    expect(close).not.toHaveBeenCalled();
    expect(revert).not.toHaveBeenCalled();
  });

  it('changes nothing in a dry run', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true, dryRun: true }, { db, reverter, manager });

    expect(report.dryRun).toBe(true);
    expect(report.considered).toBe(1);
    expect(close).not.toHaveBeenCalled();
    expect(revert).not.toHaveBeenCalled();
  });

  it('rolls back a single pull request', async () => {
    seedPr(7);
    seedPr(8);

    const report = await rollbackCommand({ json: true, pr: '8' }, { db, reverter, manager });

    expect(report.considered).toBe(1);
    expect(close.mock.calls[0][0].prNumber).toBe(8);
  });

  it('filters by repository', async () => {
    seedPr(7, 'https://github.com/acme/web.git');
    seedPr(8, 'https://github.com/other/service.git');

    const report = await rollbackCommand({ json: true, repo: 'other' }, { db, reverter, manager });

    expect(report.considered).toBe(1);
    expect(close.mock.calls[0][0].prNumber).toBe(8);
  });

  it('rolls back the pull requests of a chosen scan', async () => {
    const otherScan = seedScan();
    db.insertPR({
      scan_id: otherScan,
      repo: 'https://github.com/acme/web.git',
      pr_url: 'https://github.com/acme/web/pull/9',
      pr_number: 9,
      branch: 'mantior/auto-fix/api-v3',
      status: 'open',
      created_at: new Date().toISOString(),
      changes: '[]',
    });
    seedPr(7);

    const report = await rollbackCommand(
      { json: true, scan: String(otherScan) },
      { db, reverter, manager },
    );

    expect(report.considered).toBe(1);
    expect(report.scanId).toBe(otherScan);
    expect(close.mock.calls[0][0].prNumber).toBe(9);
  });

  it('reports the scan it rolled back', async () => {
    seedPr(7);

    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.scanId).toBe(scanId);
  });

  it('unwinds the steps that succeeded when one of them fails', async () => {
    seedPr(7);
    seedPr(8);
    close.mockImplementation(async (target: RollbackTarget) => {
      if (target.prNumber === 8) {
        throw new Error('GitHub is unreachable');
      }
      return {
        repo: target.repo,
        prNumber: target.prNumber,
        prUrl: target.prUrl,
        action: 'closed',
        detail: 'Pull request closed',
      };
    });

    const report = await rollbackCommand({ json: true }, { db, reverter, manager });

    expect(report.failed).toBe(1);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(restoreBranch).toHaveBeenCalledTimes(1);
    expect(report.closed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.outcomes[0].undone).toBe(true);
    expect(report.outcomes[0].detail).toContain('undone');
  });
});
