import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { BitbucketClient } from '../bitbucket-client';
import type { RepoRef } from '../platform';

const mockRequest = jest.fn<(config: Record<string, unknown>) => Promise<{ data: unknown }>>();

jest.mock('axios', () => {
  const actual = jest.requireActual<Record<string, unknown>>('axios');
  const create = jest.fn(() => ({ request: mockRequest }));
  return { __esModule: true, ...actual, default: { ...actual, create }, create };
});

const ref: RepoRef = {
  platform: 'bitbucket',
  host: 'bitbucket.org',
  owner: 'acme',
  repo: 'web',
  fullPath: 'acme/web',
};

function pullRequestPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    state: 'OPEN',
    title: '[Ripplefix] Auto-fix',
    created_on: '2026-01-01T00:00:00Z',
    source: { branch: { name: 'ripplefix/auto-fix' }, commit: { hash: 'head-sha' } },
    destination: { branch: { name: 'main' } },
    links: { html: { href: 'https://bitbucket.org/acme/web/pull-requests/42' } },
    ...overrides,
  };
}

describe('BitbucketClient', () => {
  beforeEach(() => {
    mockRequest.mockResolvedValue({ data: pullRequestPayload() });
  });

  it('reads the authenticated user', async () => {
    mockRequest.mockResolvedValue({ data: { username: 'ripplefix-bot' } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.getAuthenticatedUser()).toBe('ripplefix-bot');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', url: '/user' }),
    );
  });

  it('knows when it may push to the workspace', async () => {
    mockRequest.mockResolvedValue({ data: { permission: 'contributor' } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.canPushDirectly(ref)).toBe(true);
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/workspaces/acme/members/ripplefix-bot',
      }),
    );
  });

  it('treats a read-only workspace role as no push access', async () => {
    mockRequest.mockResolvedValue({ data: { permission: 'member' } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.canPushDirectly(ref)).toBe(false);
  });

  it('has no push access outside the workspace', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('not a member'), {
        isAxiosError: true,
        response: { status: 404 },
      }),
    );
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.canPushDirectly(ref)).toBe(false);
  });

  it('reports a transient failure instead of no push access', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('gateway'), { isAxiosError: true, response: { status: 503 } }),
    );
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await expect(client.canPushDirectly(ref)).rejects.toThrow(
      'Could not verify push access to acme/web on Bitbucket: gateway (HTTP 503)',
    );
  });

  it('forks a repository it may not push to', async () => {
    mockRequest.mockResolvedValue({ data: { owner: { username: 'ripplefix-bot' } } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.ensureFork(ref)).toBe('ripplefix-bot');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', url: '/repositories/acme/web/forks' }),
    );
  });

  it('builds the push URL of a repository', () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(client.authenticatedRemoteUrl(ref, 'acme')).toBe(
      'https://ripplefix-bot:token@bitbucket.org/acme/web.git',
    );
  });

  it('opens a pull request and asks for reviews', async () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    const opened = await client.openPullRequest({
      ref,
      headBranch: 'ripplefix/auto-fix',
      baseBranch: 'main',
      title: 'title',
      body: 'body',
      labels: ['ripplefix'],
      reviewers: ['alice'],
    });

    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      url: '/repositories/acme/web/pullrequests',
      data: {
        title: 'title',
        description: 'body',
        source: { branch: { name: 'ripplefix/auto-fix' } },
        destination: { branch: { name: 'main' } },
        close_source_branch: false,
      },
    });
    // Bitbucket Cloud pull requests have no labels, so only the reviewers are asked for.
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'POST',
      url: '/repositories/acme/web/pullrequests/42/reviewers',
      data: { users: [{ username: 'alice' }] },
    });
    expect(opened).toEqual({
      number: 42,
      url: 'https://bitbucket.org/acme/web/pull-requests/42',
    });
  });

  it('lists the open pull requests of a branch', async () => {
    mockRequest.mockResolvedValue({ data: { values: [pullRequestPayload()] } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    const pullRequests = await client.listOpenPullRequests(ref, 'ripplefix/auto-fix');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: '/repositories/acme/web/pullrequests',
        params: {
          state: 'OPEN',
          pagelen: 50,
          q: 'source.branch.name = "ripplefix/auto-fix"',
        },
      }),
    );
    expect(pullRequests[0].state).toBe('open');
    expect(pullRequests[0].headSha).toBe('head-sha');
  });

  it('reads a merged pull request', async () => {
    mockRequest.mockResolvedValue({
      data: pullRequestPayload({ state: 'MERGED', merge_commit: { hash: 'merge-sha' } }),
    });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    const pullRequest = await client.getPullRequest(ref, 42);

    expect(pullRequest.state).toBe('merged');
    expect(pullRequest.merged).toBe(true);
    expect(pullRequest.mergeSha).toBe('merge-sha');
  });

  it('closes a pull request by declining it', async () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await client.setPullRequestState(ref, 42, 'closed');

    expect(mockRequest).toHaveBeenCalledWith({
      method: 'POST',
      url: '/repositories/acme/web/pullrequests/42/decline',
    });
  });

  it('says so when a pull request cannot be reopened', async () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await expect(client.setPullRequestState(ref, 42, 'open')).rejects.toThrow(
      'Bitbucket Cloud cannot reopen',
    );
  });

  it('has no labels to add', async () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await expect(client.addLabels(ref, 42, ['ripplefix'])).resolves.toBeUndefined();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('survives a failing reviewer request', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('bitbucket is unhappy'), {
        isAxiosError: true,
        response: { status: 400 },
      }),
    );
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await expect(client.requestReviewers(ref, 42, ['alice'])).resolves.toBeUndefined();
  });

  it('creates and deletes branches', async () => {
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    await client.createBranch(ref, 'ripplefix/revert/pr-42', 'head-sha');
    await client.deleteBranch(ref, 'ripplefix/revert/pr-42');

    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      url: '/repositories/acme/web/refs',
      data: { name: 'ripplefix/revert/pr-42', target: { hash: 'head-sha' } },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'DELETE',
      url: '/repositories/acme/web/refs/branches/ripplefix%2Frevert%2Fpr-42',
    });
  });

  it('waits for the build statuses of a pull request', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: pullRequestPayload() })
      .mockResolvedValueOnce({ data: { values: [{ state: 'SUCCESSFUL' }] } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.waitForCI(ref, 42)).toBe('success');
  });

  it('reports a failed build', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: pullRequestPayload() })
      .mockResolvedValueOnce({ data: { values: [{ state: 'FAILED' }] } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.waitForCI(ref, 42)).toBe('failure');
  });

  it('says so when a repository reports no builds at all', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: pullRequestPayload() })
      .mockResolvedValueOnce({ data: { values: [] } });
    const client = new BitbucketClient({ token: 'token', username: 'ripplefix-bot' });

    expect(await client.waitForCI(ref, 42)).toBe('unsupported');
  });
});
