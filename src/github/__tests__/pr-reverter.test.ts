import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type {
  OpenPullRequestInput,
  OpenedPullRequest,
  PlatformClient,
  PullRequestInfo,
  RepoRef,
} from '../../platforms/platform';
import { decideRollback, PRReverter, type RollbackTarget } from '../pr-reverter';

// The git side of a rollback is mocked: no repository is ever cloned here.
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

const ref: RepoRef = {
  platform: 'github',
  host: 'github.com',
  owner: 'acme',
  repo: 'web',
  fullPath: 'acme/web',
};

const target: RollbackTarget = {
  repo: 'https://github.com/acme/web.git',
  prNumber: 42,
  prUrl: 'https://github.com/acme/web/pull/42',
  branch: 'ripplefix/auto-fix/api-v2',
  status: 'open',
};

const getPullRequest = jest.fn<(r: RepoRef, n: number) => Promise<PullRequestInfo>>();
const setPullRequestState =
  jest.fn<(r: RepoRef, n: number, s: 'open' | 'closed') => Promise<void>>();
const deleteBranch = jest.fn<(r: RepoRef, b: string) => Promise<void>>();
const createBranch = jest.fn<(r: RepoRef, b: string, s: string) => Promise<void>>();
const openPullRequest = jest.fn<(input: OpenPullRequestInput) => Promise<OpenedPullRequest>>();
const authenticatedRemoteUrl = jest.fn<(r: RepoRef, o: string) => string>();

const client = {
  platform: 'github',
  getPullRequest,
  setPullRequestState,
  deleteBranch,
  createBranch,
  openPullRequest,
  authenticatedRemoteUrl,
} as unknown as PlatformClient;

const clientFor = jest.fn<(r: RepoRef) => PlatformClient>(() => client);

function pullInfo(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 42,
    url: 'https://github.com/acme/web/pull/42',
    state: 'open',
    merged: false,
    mergeSha: 'merge-sha',
    headSha: 'head-sha',
    baseRef: 'main',
    headRef: 'ripplefix/auto-fix/api-v2',
    headOwner: 'acme',
    headRepo: 'web',
    ...overrides,
  };
}

describe('PRReverter', () => {
  beforeEach(() => {
    getPullRequest.mockResolvedValue(pullInfo());
    setPullRequestState.mockResolvedValue(undefined);
    deleteBranch.mockResolvedValue(undefined);
    createBranch.mockResolvedValue(undefined);
    openPullRequest.mockResolvedValue({ number: 99, url: 'https://github.com/acme/web/pull/99' });
    authenticatedRemoteUrl.mockReturnValue('https://x-access-token:token@github.com/acme/web.git');
    mockGit.clone.mockResolvedValue(undefined);
    mockGit.addConfig.mockResolvedValue(undefined);
    mockGit.checkoutLocalBranch.mockResolvedValue(undefined);
    mockGit.revert.mockResolvedValue(undefined);
    mockGit.addRemote.mockResolvedValue(undefined);
    mockGit.push.mockResolvedValue(undefined);
  });

  it('decides what undoing a pull request means', () => {
    expect(decideRollback('open', false)).toBe('closed');
    expect(decideRollback('closed', false)).toBe('skipped');
    expect(decideRollback('closed', true)).toBe('reverted');
    expect(decideRollback('open', true)).toBe('reverted');
  });

  it('inspects an open pull request', async () => {
    const reverter = new PRReverter(clientFor);
    const state = await reverter.inspect(target);

    expect(state.action).toBe('closed');
    expect(state.baseRef).toBe('main');
    expect(state.mergeSha).toBe('merge-sha');
    expect(state.headSha).toBe('head-sha');
    expect(state.headOwner).toBe('acme');
    expect(state.ref?.platform).toBe('github');
    expect(state.detail).toContain('closing it');
  });

  it('inspects a merged pull request', async () => {
    getPullRequest.mockResolvedValue(pullInfo({ state: 'merged', merged: true }));
    const reverter = new PRReverter(clientFor);
    const state = await reverter.inspect(target);

    expect(state.action).toBe('reverted');
    expect(state.detail).toContain('compensating');
  });

  it('inspects a pull request that was closed without merging', async () => {
    getPullRequest.mockResolvedValue(pullInfo({ state: 'closed', merged: false }));
    const reverter = new PRReverter(clientFor);
    const state = await reverter.inspect(target);

    expect(state.action).toBe('skipped');
    expect(state.detail).toContain('nothing to undo');
  });

  it('skips repositories that are not on a known platform', async () => {
    const reverter = new PRReverter(clientFor);
    const state = await reverter.inspect({ ...target, repo: 'https://example.com/acme/web.git' });

    expect(state.action).toBe('skipped');
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it('closes the pull request and deletes its branch', async () => {
    const reverter = new PRReverter(clientFor);
    const outcome = await reverter.close(target, ref);

    expect(setPullRequestState).toHaveBeenCalledWith(ref, 42, 'closed');
    expect(deleteBranch).toHaveBeenCalledWith(ref, 'ripplefix/auto-fix/api-v2');
    expect(outcome.action).toBe('closed');
    expect(outcome.detail).toBe('Pull request closed and branch deleted');
  });

  it('keeps the pull request closed when the branch is already gone', async () => {
    deleteBranch.mockRejectedValue(new Error('Reference does not exist'));
    const reverter = new PRReverter(clientFor);
    const outcome = await reverter.close(target, ref);

    expect(outcome.action).toBe('closed');
    expect(outcome.detail).toBe('Pull request closed (branch could not be deleted)');
  });

  it('reopens a pull request', async () => {
    const reverter = new PRReverter(clientFor);
    await reverter.reopen(target, ref);

    expect(setPullRequestState).toHaveBeenCalledWith(ref, 42, 'open');
  });

  it('restores a deleted branch at the head commit', async () => {
    const reverter = new PRReverter(clientFor);
    await reverter.restoreBranch(ref, 'ripplefix/auto-fix/api-v2', 'head-sha');

    expect(createBranch).toHaveBeenCalledWith(ref, 'ripplefix/auto-fix/api-v2', 'head-sha');
  });

  it('closes a compensating pull request and its branch', async () => {
    const reverter = new PRReverter(clientFor);
    await reverter.closeCompensating(ref, 99, 'ripplefix/revert/pr-42');

    expect(setPullRequestState).toHaveBeenCalledWith(ref, 99, 'closed');
    expect(deleteBranch).toHaveBeenCalledWith(ref, 'ripplefix/revert/pr-42');
  });

  it('tolerates a compensating branch that is already gone', async () => {
    deleteBranch.mockRejectedValue(new Error('Reference does not exist'));
    const reverter = new PRReverter(clientFor);

    await expect(
      reverter.closeCompensating(ref, 99, 'ripplefix/revert/pr-42'),
    ).resolves.toBeUndefined();
  });

  it('opens a compensating pull request for a merged migration', async () => {
    const reverter = new PRReverter(clientFor);
    const outcome = await reverter.revert(target, ref, 'merge-sha', 'main');

    expect(mockGit.revert).toHaveBeenCalledWith('merge-sha', { '-m': '1', '--no-edit': null });
    expect(mockGit.checkoutLocalBranch).toHaveBeenCalledWith('ripplefix/revert/pr-42');
    expect(mockGit.push).toHaveBeenCalledWith('rollback', 'ripplefix/revert/pr-42', [
      '--set-upstream',
    ]);
    expect(openPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        headBranch: 'ripplefix/revert/pr-42',
        baseBranch: 'main',
        headOwner: 'acme',
      }),
    );
    expect(outcome.action).toBe('reverted');
    expect(outcome.compensatingPrUrl).toBe('https://github.com/acme/web/pull/99');
  });
});
