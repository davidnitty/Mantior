import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { AzureDevOpsClient } from '../azure-devops-client';
import type { RepoRef } from '../platform';

const mockRequest = jest.fn<(config: Record<string, unknown>) => Promise<{ data: unknown }>>();

jest.mock('axios', () => {
  const actual = jest.requireActual<Record<string, unknown>>('axios');
  const create = jest.fn(() => ({ request: mockRequest }));
  return { __esModule: true, ...actual, default: { ...actual, create }, create };
});

const ref: RepoRef = {
  platform: 'azuredevops',
  host: 'dev.azure.com',
  owner: 'Payments',
  repo: 'web',
  fullPath: 'acme/Payments/_git/web',
  organization: 'acme',
};

function client(): AzureDevOpsClient {
  return new AzureDevOpsClient({
    token: 'pat',
    host: 'dev.azure.com',
    organization: 'acme',
    project: 'Payments',
  });
}

/** Answer each request by the part of the URL it carries. */
function mockByUrl(handlers: Record<string, unknown>): void {
  mockRequest.mockImplementation((config: Record<string, unknown>) => {
    const url = String(config.url ?? '');
    for (const [pattern, data] of Object.entries(handlers)) {
      if (url.includes(pattern)) {
        return Promise.resolve({ data });
      }
    }
    return Promise.resolve({ data: {} });
  });
}

function pullRequestPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pullRequestId: 7,
    status: 'active',
    title: '[Ripplefix] Auto-fix',
    creationDate: '2026-01-01T00:00:00Z',
    sourceRefName: 'refs/heads/ripplefix/auto-fix',
    targetRefName: 'refs/heads/main',
    lastMergeSourceCommit: { commitId: 'head-sha' },
    ...overrides,
  };
}

describe('AzureDevOpsClient', () => {
  beforeEach(() => {
    mockRequest.mockResolvedValue({ data: pullRequestPayload() });
  });

  it('reads the authenticated user', async () => {
    mockRequest.mockResolvedValue({ data: { uniqueName: 'ripplefix-bot@acme.com' } });

    expect(await client().getAuthenticatedUser()).toBe('ripplefix-bot@acme.com');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        url: 'https://dev.azure.com/acme/_apis/profile/profiles/me?api-version=7.1-preview.1',
      }),
    );
  });

  it('knows when it may push directly', async () => {
    mockRequest.mockResolvedValue({
      data: { id: 'repo-1', name: 'web', permissions: { push: true } },
    });

    expect(await client().canPushDirectly(ref)).toBe(true);
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web?includePermissions=true&api-version=7.1',
      }),
    );
  });

  it('has no push access when the repository cannot be read', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('TF401019'), {
        isAxiosError: true,
        response: { status: 404 },
      }),
    );

    expect(await client().canPushDirectly(ref)).toBe(false);
  });

  it('reports a transient failure instead of no push access', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('gateway'), { isAxiosError: true, response: { status: 503 } }),
    );

    await expect(client().canPushDirectly(ref)).rejects.toThrow(
      'Could not verify push access to acme/Payments/_git/web on Azure DevOps: gateway (HTTP 503)',
    );
  });

  it('forks a repository it may not push to', async () => {
    mockByUrl({
      includePermissions: { id: 'repo-1', name: 'web', project: { name: 'Payments' } },
      '/fork': {
        repository: { id: 'repo-2', name: 'web-fork', project: { name: 'Payments' } },
      },
    });

    expect(await client().ensureFork(ref)).toBe('Payments/web-fork');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: 'https://dev.azure.com/acme/_apis/code/repositories/repo-1/fork?api-version=7.1-preview.1',
        data: { name: 'web-fork', project: { name: 'Payments' } },
      }),
    );
  });

  it('builds the push URL of a repository', () => {
    expect(client().authenticatedRemoteUrl(ref, ref.owner)).toBe(
      'https://pat@dev.azure.com/acme/Payments/_git/web',
    );
  });

  it('builds the push URL of a fork', () => {
    expect(client().authenticatedRemoteUrl(ref, 'Payments/web-fork')).toBe(
      'https://pat@dev.azure.com/acme/Payments/_git/web-fork',
    );
  });

  it('opens a pull request and asks for reviews', async () => {
    mockByUrl({
      '/reviewers': {},
      '/identities': { value: [{ id: 'guid-1', uniqueName: 'alice' }] },
      '/pullrequests': pullRequestPayload(),
    });

    const opened = await client().openPullRequest({
      ref,
      headBranch: 'ripplefix/auto-fix',
      baseBranch: 'main',
      title: 'title',
      body: 'body',
      labels: ['ripplefix'],
      reviewers: ['alice'],
    });

    expect(mockRequest).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/pullrequests?api-version=7.1',
      data: {
        sourceRefName: 'refs/heads/ripplefix/auto-fix',
        targetRefName: 'refs/heads/main',
        title: 'title',
        description: 'body',
        isDraft: false,
      },
    });
    // Azure DevOps pull requests have no labels, so only the reviewers are asked for.
    expect(mockRequest).toHaveBeenCalledWith({
      method: 'POST',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/pullrequests/7/reviewers?api-version=7.1',
      data: [{ id: 'guid-1' }],
    });
    expect(opened).toEqual({
      number: 7,
      url: 'https://dev.azure.com/acme/Payments/_git/web/pullrequest/7',
    });
  });

  it('points a pull request at the forked source repository', async () => {
    mockByUrl({
      '/_apis/git/repositories?': {
        value: [{ id: 'repo-2', name: 'web-fork', project: { name: 'Payments' } }],
      },
      '/pullrequests': pullRequestPayload(),
    });

    await client().openPullRequest({
      ref,
      headBranch: 'ripplefix/auto-fix',
      headOwner: 'Payments/web-fork',
      baseBranch: 'main',
      title: 'title',
      body: 'body',
    });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        data: expect.objectContaining({
          repository: { id: 'repo-2', name: 'web-fork' },
        }),
      }),
    );
  });

  it('lists the open pull requests of a branch', async () => {
    mockRequest.mockResolvedValue({ data: { value: [pullRequestPayload()] } });

    const pullRequests = await client().listOpenPullRequests(ref, 'ripplefix/auto-fix');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/pullrequests',
        params: {
          'searchCriteria.status': 'active',
          'api-version': '7.1',
          'searchCriteria.sourceRefName': 'refs/heads/ripplefix/auto-fix',
        },
      }),
    );
    expect(pullRequests[0].state).toBe('open');
    expect(pullRequests[0].headSha).toBe('head-sha');
    expect(pullRequests[0].headRef).toBe('ripplefix/auto-fix');
  });

  it('reads a merged pull request', async () => {
    mockRequest.mockResolvedValue({
      data: pullRequestPayload({
        status: 'completed',
        lastMergeCommit: { commitId: 'merge-sha' },
      }),
    });

    const pullRequest = await client().getPullRequest(ref, 7);

    expect(pullRequest.state).toBe('merged');
    expect(pullRequest.merged).toBe(true);
    expect(pullRequest.mergeSha).toBe('merge-sha');
  });

  it('closes and reopens a pull request', async () => {
    await client().setPullRequestState(ref, 7, 'closed');
    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'PATCH',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/pullrequests/7?api-version=7.1',
      data: { status: 'abandoned' },
    });

    await client().setPullRequestState(ref, 7, 'open');
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'PATCH',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/pullrequests/7?api-version=7.1',
      data: { status: 'active' },
    });
  });

  it('has no labels to add', async () => {
    await expect(client().addLabels(ref, 7, ['ripplefix'])).resolves.toBeUndefined();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('skips a reviewer that matches no Azure identity', async () => {
    mockByUrl({ '/identities': { value: [{ id: 'guid-2', uniqueName: 'bob' }] } });

    await expect(client().requestReviewers(ref, 7, ['alice'])).resolves.toBeUndefined();
    expect(mockRequest).not.toHaveBeenCalledWith(
      expect.objectContaining({ url: expect.stringContaining('/reviewers') }),
    );
  });

  it('survives a failing reviewer request', async () => {
    mockByUrl({ '/identities': { value: [{ id: 'guid-1', uniqueName: 'alice' }] } });
    mockRequest.mockImplementation((config: Record<string, unknown>) => {
      const url = String(config.url ?? '');
      if (url.includes('/reviewers')) {
        return Promise.reject(
          Object.assign(new Error('reviewers refused'), {
            isAxiosError: true,
            response: { status: 400 },
          }),
        );
      }
      return Promise.resolve({ data: { value: [{ id: 'guid-1', uniqueName: 'alice' }] } });
    });

    await expect(client().requestReviewers(ref, 7, ['alice'])).resolves.toBeUndefined();
  });

  it('creates and deletes branches', async () => {
    mockByUrl({
      '/git/refs': { value: [{ name: 'refs/heads/ripplefix/revert/pr-7', objectId: 'sha-1' }] },
    });

    await client().createBranch(ref, 'ripplefix/revert/pr-7', 'head-sha');
    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/refs?api-version=7.1',
      data: [
        {
          name: 'refs/heads/ripplefix/revert/pr-7',
          oldObjectId: '0000000000000000000000000000000000000000',
          newObjectId: 'head-sha',
        },
      ],
    });

    await client().deleteBranch(ref, 'ripplefix/revert/pr-7');
    expect(mockRequest).toHaveBeenNthCalledWith(3, {
      method: 'PATCH',
      url: 'https://dev.azure.com/acme/Payments/_apis/git/repositories/web/refs?api-version=7.1',
      data: [
        {
          name: 'refs/heads/ripplefix/revert/pr-7',
          oldObjectId: 'sha-1',
          newObjectId: '0000000000000000000000000000000000000000',
        },
      ],
    });
  });

  it('waits for the pipeline status of a pull request', async () => {
    mockByUrl({
      '/statuses': { value: [{ state: 'succeeded' }] },
      '/pullrequests/7': pullRequestPayload(),
    });

    expect(await client().waitForCI(ref, 7)).toBe('success');
  });

  it('reports a failed pipeline', async () => {
    mockByUrl({
      '/statuses': { value: [{ state: 'failed' }] },
      '/pullrequests/7': pullRequestPayload(),
    });

    expect(await client().waitForCI(ref, 7)).toBe('failure');
  });

  it('says so when a repository reports no pipeline at all', async () => {
    mockByUrl({
      '/statuses': { value: [] },
      '/pullrequests/7': pullRequestPayload(),
    });

    expect(await client().waitForCI(ref, 7)).toBe('unsupported');
  });
});
