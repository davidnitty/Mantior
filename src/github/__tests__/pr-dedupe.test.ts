import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { PlatformClient, PullRequestInfo, RepoRef } from '../../platforms/platform';
import { PRDeduplicator } from '../pr-dedupe';

const ref: RepoRef = {
  platform: 'github',
  host: 'github.com',
  owner: 'acme',
  repo: 'web',
  fullPath: 'acme/web',
};

const listOpenPullRequests = jest.fn<(r: RepoRef, branch?: string) => Promise<PullRequestInfo[]>>();
const setPullRequestState =
  jest.fn<(r: RepoRef, n: number, s: 'open' | 'closed') => Promise<void>>();

const client = { listOpenPullRequests, setPullRequestState } as unknown as PlatformClient;
const clientFor = jest.fn<(r: RepoRef) => PlatformClient>(() => client);

function pullInfo(overrides: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 42,
    url: 'https://github.com/acme/web/pull/42',
    state: 'open',
    merged: false,
    title: '[Ripplefix] Auto-fix',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('PRDeduplicator', () => {
  beforeEach(() => {
    listOpenPullRequests.mockResolvedValue([]);
    setPullRequestState.mockResolvedValue(undefined);
  });

  it('finds an open pull request of the same branch', async () => {
    listOpenPullRequests.mockResolvedValue([pullInfo()]);
    const deduper = new PRDeduplicator(clientFor);

    const result = await deduper.findExistingPR(ref, 'ripplefix/auto-fix');

    expect(listOpenPullRequests).toHaveBeenCalledWith(ref, 'ripplefix/auto-fix');
    expect(result).toEqual({
      exists: true,
      prNumber: 42,
      prUrl: 'https://github.com/acme/web/pull/42',
    });
  });

  it('matches by title when no branch is given', async () => {
    listOpenPullRequests.mockResolvedValue([
      pullInfo({ title: 'Some other change' }),
      pullInfo({ number: 43, title: '[Ripplefix] Auto-fix 2' }),
    ]);
    const deduper = new PRDeduplicator(clientFor);

    const result = await deduper.findExistingPR(ref, '');

    expect(result.exists).toBe(true);
    expect(result.prNumber).toBe(43);
  });

  it('finds nothing when no pull request matches', async () => {
    listOpenPullRequests.mockResolvedValue([pullInfo({ title: 'Someone else' })]);
    const deduper = new PRDeduplicator(clientFor);

    expect(await deduper.findExistingPR(ref, '')).toEqual({ exists: false });
  });

  it('survives a failing pull request list', async () => {
    listOpenPullRequests.mockRejectedValue(new Error('GitHub is unreachable'));
    const deduper = new PRDeduplicator(clientFor);

    expect(await deduper.findExistingPR(ref, 'ripplefix/auto-fix')).toEqual({ exists: false });
  });

  it('closes pull requests that have been open for too long', async () => {
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    listOpenPullRequests.mockResolvedValue([
      pullInfo({ number: 41, createdAt: stale }),
      pullInfo({ number: 42 }),
    ]);
    const deduper = new PRDeduplicator(clientFor);

    await deduper.closeStalePRs(ref, 'ripplefix/auto-fix');

    expect(setPullRequestState).toHaveBeenCalledTimes(1);
    expect(setPullRequestState).toHaveBeenCalledWith(ref, 41, 'closed');
  });

  it('survives a failing list when closing stale pull requests', async () => {
    listOpenPullRequests.mockRejectedValue(new Error('GitHub is unreachable'));
    const deduper = new PRDeduplicator(clientFor);

    await expect(deduper.closeStalePRs(ref, 'ripplefix/auto-fix')).resolves.toBeUndefined();
    expect(setPullRequestState).not.toHaveBeenCalled();
  });
});
