import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Octokit } from '@octokit/rest';

import { decideRollback, parseRepoUrl, PRReverter, type RollbackTarget } from '../pr-reverter';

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

const mockPulls = {
  get: jest.fn<(args: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }>>(),
  update: jest.fn<(args: Record<string, unknown>) => Promise<{ data: Record<string, unknown> }>>(),
  create:
    jest.fn<
      (args: Record<string, unknown>) => Promise<{ data: { html_url: string; number: number } }>
    >(),
};

const mockGitApi = {
  deleteRef: jest.fn<(args: Record<string, unknown>) => Promise<unknown>>(),
  createRef: jest.fn<(args: Record<string, unknown>) => Promise<unknown>>(),
};

const octokit = { pulls: mockPulls, git: mockGitApi } as unknown as Octokit;

const target: RollbackTarget = {
  repo: 'https://github.com/acme/web.git',
  prNumber: 42,
  prUrl: 'https://github.com/acme/web/pull/42',
  branch: 'mantior/auto-fix/api-v2',
  status: 'open',
};

function pullData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: 'open',
    merged: false,
    merge_commit_sha: 'merge-sha',
    base: { ref: 'main' },
    head: { sha: 'head-sha', repo: { owner: { login: 'acme' }, name: 'web' } },
    ...overrides,
  };
}

describe('PRReverter', () => {
  beforeEach(() => {
    mockPulls.get.mockResolvedValue({ data: pullData() });
    mockPulls.update.mockResolvedValue({ data: {} });
    mockPulls.create.mockResolvedValue({
      data: { html_url: 'https://github.com/acme/web/pull/99', number: 99 },
    });
    mockGitApi.deleteRef.mockResolvedValue(undefined);
    mockGitApi.createRef.mockResolvedValue(undefined);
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

  it('parses GitHub repository URLs', () => {
    expect(parseRepoUrl('https://github.com/acme/web.git')).toEqual({ owner: 'acme', repo: 'web' });
    expect(parseRepoUrl('git@github.com:acme/web.git')).toEqual({ owner: 'acme', repo: 'web' });
    expect(parseRepoUrl('https://github.com/acme/web/pull/42')).toEqual({
      owner: 'acme',
      repo: 'web',
    });
    expect(parseRepoUrl('not-a-repo')).toBeUndefined();
  });

  it('inspects an open pull request', async () => {
    const reverter = new PRReverter(octokit, 'token');
    const state = await reverter.inspect(target);

    expect(state.action).toBe('closed');
    expect(state.state).toBe('open');
    expect(state.baseRef).toBe('main');
    expect(state.mergeSha).toBe('merge-sha');
    expect(state.headSha).toBe('head-sha');
    expect(state.headOwner).toBe('acme');
    expect(state.headRepo).toBe('web');
    expect(state.detail).toContain('closing it');
  });

  it('inspects a merged pull request', async () => {
    mockPulls.get.mockResolvedValue({ data: pullData({ state: 'closed', merged: true }) });
    const reverter = new PRReverter(octokit, 'token');
    const state = await reverter.inspect(target);

    expect(state.action).toBe('reverted');
    expect(state.detail).toContain('compensating');
  });

  it('inspects a pull request that was closed without merging', async () => {
    mockPulls.get.mockResolvedValue({ data: pullData({ state: 'closed', merged: false }) });
    const reverter = new PRReverter(octokit, 'token');
    const state = await reverter.inspect(target);

    expect(state.action).toBe('skipped');
    expect(state.detail).toContain('nothing to undo');
  });

  it('skips repositories that are not on GitHub', async () => {
    const reverter = new PRReverter(octokit, 'token');
    const state = await reverter.inspect({ ...target, repo: 'https://gitlab.com/acme/web.git' });

    expect(state.action).toBe('skipped');
    expect(mockPulls.get).not.toHaveBeenCalled();
  });

  it('closes the pull request and deletes its branch', async () => {
    const reverter = new PRReverter(octokit, 'token');
    const outcome = await reverter.close(target, 'acme', 'web');

    expect(mockPulls.update).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      pull_number: 42,
      state: 'closed',
    });
    expect(mockGitApi.deleteRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      ref: 'heads/mantior/auto-fix/api-v2',
    });
    expect(outcome.action).toBe('closed');
    expect(outcome.detail).toBe('Pull request closed and branch deleted');
  });

  it('keeps the pull request closed when the branch is already gone', async () => {
    mockGitApi.deleteRef.mockRejectedValue(new Error('Reference does not exist'));
    const reverter = new PRReverter(octokit, 'token');
    const outcome = await reverter.close(target, 'acme', 'web');

    expect(outcome.action).toBe('closed');
    expect(outcome.detail).toBe('Pull request closed (branch could not be deleted)');
  });

  it('reopens a pull request', async () => {
    const reverter = new PRReverter(octokit, 'token');
    await reverter.reopen(target, 'acme', 'web');

    expect(mockPulls.update).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      pull_number: 42,
      state: 'open',
    });
  });

  it('restores a deleted branch at the head commit', async () => {
    const reverter = new PRReverter(octokit, 'token');
    await reverter.restoreBranch('acme', 'web', 'mantior/auto-fix/api-v2', 'head-sha');

    expect(mockGitApi.createRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      ref: 'refs/heads/mantior/auto-fix/api-v2',
      sha: 'head-sha',
    });
  });

  it('closes a compensating pull request and its branch', async () => {
    const reverter = new PRReverter(octokit, 'token');
    await reverter.closeCompensating('acme', 'web', 99, 'mantior/revert/pr-42');

    expect(mockPulls.update).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      pull_number: 99,
      state: 'closed',
    });
    expect(mockGitApi.deleteRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      ref: 'heads/mantior/revert/pr-42',
    });
  });

  it('tolerates a compensating branch that is already gone', async () => {
    mockGitApi.deleteRef.mockRejectedValue(new Error('Reference does not exist'));
    const reverter = new PRReverter(octokit, 'token');

    await expect(
      reverter.closeCompensating('acme', 'web', 99, 'mantior/revert/pr-42'),
    ).resolves.toBeUndefined();
  });

  it('opens a compensating pull request for a merged migration', async () => {
    const reverter = new PRReverter(octokit, 'token');
    const outcome = await reverter.revert(
      target,
      'acme',
      'web',
      'merge-sha',
      'main',
      'acme',
      'web',
    );

    expect(mockGit.revert).toHaveBeenCalledWith('merge-sha', { '-m': '1', '--no-edit': null });
    expect(mockGit.checkoutLocalBranch).toHaveBeenCalledWith('mantior/revert/pr-42');
    expect(mockGit.addRemote).toHaveBeenCalledWith(
      'rollback',
      'https://x-access-token:token@github.com/acme/web.git',
    );
    expect(mockGit.push).toHaveBeenCalledWith('rollback', 'mantior/revert/pr-42', [
      '--set-upstream',
    ]);
    expect(mockPulls.create).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'web',
        head: 'acme:mantior/revert/pr-42',
        base: 'main',
      }),
    );
    expect(outcome.action).toBe('reverted');
    expect(outcome.compensatingPrUrl).toBe('https://github.com/acme/web/pull/99');
  });
});
