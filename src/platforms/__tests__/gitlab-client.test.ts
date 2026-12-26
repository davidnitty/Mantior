import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { GitLabClient } from '../gitlab-client';
import type { RepoRef } from '../platform';

const mockRequest = jest.fn<(config: Record<string, unknown>) => Promise<{ data: unknown }>>();

jest.mock('axios', () => {
  const actual = jest.requireActual<Record<string, unknown>>('axios');
  const create = jest.fn(() => ({ request: mockRequest }));
  return { __esModule: true, ...actual, default: { ...actual, create }, create };
});

const ref: RepoRef = {
  platform: 'gitlab',
  host: 'gitlab.com',
  owner: 'group',
  repo: 'web',
  fullPath: 'group/web',
};

const PROJECT = 'group%2Fweb';

function mergeRequestPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iid: 42,
    web_url: 'https://gitlab.com/group/web/-/merge_requests/42',
    state: 'opened',
    title: '[Ripplefix] Auto-fix',
    created_at: '2026-01-01T00:00:00Z',
    source_branch: 'ripplefix/auto-fix',
    target_branch: 'main',
    sha: 'head-sha',
    merged_at: null,
    ...overrides,
  };
}

describe('GitLabClient', () => {
  beforeEach(() => {
    mockRequest.mockResolvedValue({ data: mergeRequestPayload() });
  });

  it('reads the authenticated user', async () => {
    mockRequest.mockResolvedValue({ data: { username: 'ripplefix-bot' } });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.getAuthenticatedUser()).toBe('ripplefix-bot');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'GET', url: '/user' }),
    );
  });

  it('knows when it may push directly', async () => {
    mockRequest.mockResolvedValue({
      data: { permissions: { project_access: { access_level: 30 } } },
    });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.canPushDirectly(ref)).toBe(true);
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ url: `/projects/${PROJECT}` }),
    );
  });

  it('counts a group role as push access', async () => {
    mockRequest.mockResolvedValue({
      data: { permissions: { group_access: { access_level: 40 } } },
    });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.canPushDirectly(ref)).toBe(true);
  });

  it('has no push access without permissions', async () => {
    mockRequest.mockResolvedValue({ data: { permissions: {} } });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.canPushDirectly(ref)).toBe(false);
  });

  it('reports a transient failure instead of no push access', async () => {
    mockRequest.mockRejectedValue(
      Object.assign(new Error('gateway'), { isAxiosError: true, response: { status: 503 } }),
    );
    const client = new GitLabClient({ token: 'token' });

    await expect(client.canPushDirectly(ref)).rejects.toThrow(
      'Could not verify push access to group/web on GitLab: gateway (HTTP 503)',
    );
  });

  it('forks a project it may not push to', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: { permissions: {} } })
      .mockResolvedValueOnce({ data: { username: 'ripplefix-bot' } })
      .mockResolvedValueOnce({ data: { path_with_namespace: 'ripplefix-bot/web' } });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.ensureFork(ref)).toBe('ripplefix-bot');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'POST', url: `/projects/${PROJECT}/fork` }),
    );
  });

  it('reuses a project that is already a fork', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: { username: 'ripplefix-bot' } })
      .mockResolvedValueOnce({
        data: { forked_from_project: { id: 7 }, path_with_namespace: 'ripplefix-bot/web' },
      });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.ensureFork(ref)).toBe('ripplefix-bot');
  });

  it('builds the push URL of a project', () => {
    const client = new GitLabClient({ token: 'token' });

    expect(client.authenticatedRemoteUrl(ref, 'group')).toBe(
      'https://oauth2:token@gitlab.com/group/web.git',
    );
  });

  it('builds the push URL of a self-hosted GitLab', () => {
    const client = new GitLabClient({ token: 'token', baseUrl: 'https://gitlab.acme.com' });
    const hosted: RepoRef = { ...ref, host: 'gitlab.acme.com' };

    expect(client.authenticatedRemoteUrl(hosted, 'group')).toBe(
      'https://oauth2:token@gitlab.acme.com/group/web.git',
    );
  });

  it('opens a merge request, with labels and reviewers', async () => {
    const client = new GitLabClient({ token: 'token' });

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
      url: `/projects/${PROJECT}/merge_requests`,
      data: {
        source_branch: 'ripplefix/auto-fix',
        target_branch: 'main',
        title: 'title',
        description: 'body',
      },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'PUT',
      url: `/projects/${PROJECT}/merge_requests/42`,
      data: { add_labels: 'ripplefix' },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(3, {
      method: 'PUT',
      url: `/projects/${PROJECT}/merge_requests/42`,
      data: { reviewer_usernames: 'alice' },
    });
    expect(opened).toEqual({ number: 42, url: 'https://gitlab.com/group/web/-/merge_requests/42' });
  });

  it('lists the open merge requests of a branch', async () => {
    mockRequest.mockResolvedValue({ data: [mergeRequestPayload()] });
    const client = new GitLabClient({ token: 'token' });

    const mergeRequests = await client.listOpenPullRequests(ref, 'ripplefix/auto-fix');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: `/projects/${PROJECT}/merge_requests`,
        params: { state: 'opened', per_page: 50, source_branch: 'ripplefix/auto-fix' },
      }),
    );
    expect(mergeRequests[0].state).toBe('open');
  });

  it('reads a merged merge request', async () => {
    mockRequest.mockResolvedValue({
      data: mergeRequestPayload({ state: 'merged', merged_at: '2026-01-02T00:00:00Z' }),
    });
    const client = new GitLabClient({ token: 'token' });

    const mergeRequest = await client.getPullRequest(ref, 42);

    expect(mergeRequest.state).toBe('merged');
    expect(mergeRequest.merged).toBe(true);
  });

  it('closes and reopens merge requests', async () => {
    const client = new GitLabClient({ token: 'token' });

    await client.setPullRequestState(ref, 42, 'closed');
    await client.setPullRequestState(ref, 42, 'open');

    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'PUT',
      url: `/projects/${PROJECT}/merge_requests/42`,
      data: { state_event: 'close' },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'PUT',
      url: `/projects/${PROJECT}/merge_requests/42`,
      data: { state_event: 'reopen' },
    });
  });

  it('survives a failing label or reviewer request', async () => {
    // A 4xx is not retried: repeating a bad request never helps.
    mockRequest.mockRejectedValue(
      Object.assign(new Error('gitlab is unhappy'), {
        isAxiosError: true,
        response: { status: 400 },
      }),
    );
    const client = new GitLabClient({ token: 'token' });

    await expect(client.addLabels(ref, 42, ['ripplefix'])).resolves.toBeUndefined();
    await expect(client.requestReviewers(ref, 42, ['alice'])).resolves.toBeUndefined();
  });

  it('retries a transient platform failure', async () => {
    mockRequest
      .mockRejectedValueOnce(
        Object.assign(new Error('gateway'), {
          isAxiosError: true,
          response: { status: 502 },
        }),
      )
      .mockResolvedValueOnce({ data: { username: 'ripplefix-bot' } });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.getAuthenticatedUser()).toBe('ripplefix-bot');
  });

  it('creates and deletes branches', async () => {
    const client = new GitLabClient({ token: 'token' });

    await client.createBranch(ref, 'ripplefix/revert/pr-42', 'head-sha');
    await client.deleteBranch(ref, 'ripplefix/revert/pr-42');

    expect(mockRequest).toHaveBeenNthCalledWith(1, {
      method: 'POST',
      url: `/projects/${PROJECT}/repository/branches`,
      data: { branch: 'ripplefix/revert/pr-42', ref: 'head-sha' },
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, {
      method: 'DELETE',
      url: `/projects/${PROJECT}/repository/branches/ripplefix%2Frevert%2Fpr-42`,
    });
  });

  it('waits for the pipeline of a merge request', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: mergeRequestPayload() })
      .mockResolvedValueOnce({ data: [{ status: 'success' }] });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.waitForCI(ref, 42)).toBe('success');
  });

  it('reports a failed pipeline', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: mergeRequestPayload() })
      .mockResolvedValueOnce({ data: [{ status: 'failed' }] });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.waitForCI(ref, 42)).toBe('failure');
  });

  it('says so when a platform reports no pipeline at all', async () => {
    mockRequest
      .mockResolvedValueOnce({ data: mergeRequestPayload() })
      .mockResolvedValueOnce({ data: [] });
    const client = new GitLabClient({ token: 'token' });

    expect(await client.waitForCI(ref, 42)).toBe('unsupported');
  });
});
