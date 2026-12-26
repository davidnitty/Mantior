import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import { GitHubClient, githubApiBaseUrl } from '../github-client';
import type { RepoRef } from '../platform';

const mockGetAuthenticated = jest.fn<() => Promise<{ data: { login: string } }>>();
const mockPermissionLevel = jest.fn<() => Promise<{ data: { permission: string } }>>();
const mockCreateFork = jest.fn<() => Promise<unknown>>();
const mockListForks = jest.fn<() => Promise<{ data: Array<{ owner: { login: string } }> }>>();
const mockPullsCreate = jest.fn<() => Promise<{ data: { number: number; html_url: string } }>>();
const mockPullsList = jest.fn<() => Promise<{ data: Array<Record<string, unknown>> }>>();
const mockPullsGet = jest.fn<() => Promise<{ data: Record<string, unknown> }>>();
const mockPullsUpdate = jest.fn<() => Promise<unknown>>();
const mockRequestReviewers = jest.fn<() => Promise<unknown>>();
const mockAddLabels = jest.fn<() => Promise<unknown>>();
const mockCreateRef = jest.fn<() => Promise<unknown>>();
const mockDeleteRef = jest.fn<() => Promise<unknown>>();
const mockListForRef =
  jest.fn<
    () => Promise<{ data: { check_runs: Array<{ status: string; conclusion?: string }> } }>
  >();
const mockListForOrg = jest.fn<() => Promise<unknown>>();
const mockPaginate =
  jest.fn<(method: unknown, params: unknown) => Promise<Array<Record<string, unknown>>>>();

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn(() => ({
    paginate: mockPaginate,
    users: { getAuthenticated: mockGetAuthenticated },
    repos: {
      getCollaboratorPermissionLevel: mockPermissionLevel,
      createFork: mockCreateFork,
      listForks: mockListForks,
      listForOrg: mockListForOrg,
    },
    pulls: {
      create: mockPullsCreate,
      list: mockPullsList,
      get: mockPullsGet,
      update: mockPullsUpdate,
      requestReviewers: mockRequestReviewers,
    },
    issues: { addLabels: mockAddLabels },
    git: { createRef: mockCreateRef, deleteRef: mockDeleteRef },
    checks: { listForRef: mockListForRef },
  })),
}));

const ref: RepoRef = {
  platform: 'github',
  host: 'github.com',
  owner: 'acme',
  repo: 'web',
  fullPath: 'acme/web',
};

function pullPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    html_url: 'https://github.com/acme/web/pull/42',
    state: 'open',
    merged: false,
    merge_commit_sha: 'merge-sha',
    head: {
      sha: 'head-sha',
      ref: 'ripplefix/auto-fix',
      repo: { name: 'web', owner: { login: 'acme' } },
    },
    base: { ref: 'main' },
    title: '[Ripplefix] Auto-fix',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('githubApiBaseUrl', () => {
  it('is undefined for github.com', () => {
    expect(githubApiBaseUrl()).toBeUndefined();
  });

  it('adds the enterprise API path', () => {
    expect(githubApiBaseUrl('https://github.acme.com')).toBe('https://github.acme.com/api/v3');
  });

  it('keeps an API path that is already there', () => {
    expect(githubApiBaseUrl('https://github.acme.com/api/v3')).toBe(
      'https://github.acme.com/api/v3',
    );
  });
});

describe('GitHubClient', () => {
  beforeEach(() => {
    mockGetAuthenticated.mockResolvedValue({ data: { login: 'ripplefix-bot' } });
    mockPermissionLevel.mockResolvedValue({ data: { permission: 'write' } });
    mockCreateFork.mockResolvedValue({});
    mockListForks.mockResolvedValue({ data: [] });
    mockPullsCreate.mockResolvedValue({
      data: { number: 42, html_url: 'https://github.com/acme/web/pull/42' },
    });
    mockPullsList.mockResolvedValue({ data: [pullPayload()] });
    mockPullsGet.mockResolvedValue({ data: pullPayload() });
    mockPullsUpdate.mockResolvedValue({});
    mockRequestReviewers.mockResolvedValue({});
    mockAddLabels.mockResolvedValue({});
    mockCreateRef.mockResolvedValue({});
    mockDeleteRef.mockResolvedValue({});
    mockListForRef.mockResolvedValue({ data: { check_runs: [] } });
    mockListForOrg.mockResolvedValue({});
    mockPaginate.mockResolvedValue([]);
  });

  it('reads the authenticated user', async () => {
    const client = new GitHubClient({ token: 'token' });

    expect(await client.getAuthenticatedUser()).toBe('ripplefix-bot');
  });

  it('knows when it may push directly', async () => {
    const client = new GitHubClient({ token: 'token' });

    expect(await client.canPushDirectly(ref)).toBe(true);

    mockPermissionLevel.mockResolvedValue({ data: { permission: 'read' } });
    expect(await client.canPushDirectly(ref)).toBe(false);
  });

  it('treats a non-rate-limit 403 or 404 from the permission endpoint as no direct access', async () => {
    const client = new GitHubClient({ token: 'token', retryDelayMs: 0 });

    mockPermissionLevel.mockRejectedValueOnce(
      Object.assign(new Error('Resource not accessible'), { status: 403 }),
    );
    expect(await client.canPushDirectly(ref)).toBe(false);

    mockPermissionLevel.mockRejectedValueOnce(
      Object.assign(new Error('Not Found'), { status: 404 }),
    );
    expect(await client.canPushDirectly(ref)).toBe(false);
    expect(mockPermissionLevel).toHaveBeenCalledTimes(2);
  });

  it('retries a transient push-access failure and uses the answer once it recovers', async () => {
    mockPermissionLevel
      .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502 }))
      .mockResolvedValueOnce({ data: { permission: 'write' } });
    const client = new GitHubClient({ token: 'token', retryDelayMs: 0 });

    expect(await client.canPushDirectly(ref)).toBe(true);
    expect(mockPermissionLevel).toHaveBeenCalledTimes(2);
  });

  it('treats a rate-limited 403 as transient, not as no access', async () => {
    mockPermissionLevel
      .mockRejectedValueOnce(
        Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 403 }),
      )
      .mockResolvedValueOnce({ data: { permission: 'admin' } });
    const client = new GitHubClient({ token: 'token', retryDelayMs: 0 });

    expect(await client.canPushDirectly(ref)).toBe(true);
    expect(mockPermissionLevel).toHaveBeenCalledTimes(2);
  });

  it('throws instead of returning false when push access cannot be verified', async () => {
    mockPermissionLevel.mockRejectedValue(
      Object.assign(new Error('fetch failed'), { status: 500 }),
    );
    const client = new GitHubClient({ token: 'token', retryDelayMs: 0 });

    await expect(client.canPushDirectly(ref)).rejects.toThrow(
      'Could not verify push access to acme/web on GitHub: fetch failed',
    );
    expect(mockPermissionLevel).toHaveBeenCalledTimes(3);
  });

  it('does not claim no access when the token itself is rejected', async () => {
    mockGetAuthenticated.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 }),
    );
    const client = new GitHubClient({ token: 'token', retryDelayMs: 0 });

    await expect(client.canPushDirectly(ref)).rejects.toThrow(
      'Could not verify push access to acme/web on GitHub: Bad credentials',
    );
    expect(mockPermissionLevel).not.toHaveBeenCalled();
  });

  it('falls back to a fork when it may not push directly', async () => {
    mockPermissionLevel.mockResolvedValue({ data: { permission: 'read' } });
    const client = new GitHubClient({ token: 'token' });

    expect(await client.ensureFork(ref)).toBe('ripplefix-bot');
    expect(mockCreateFork).toHaveBeenCalled();
  });

  it('reuses a fork that already exists', async () => {
    mockListForks.mockResolvedValue({ data: [{ owner: { login: 'ripplefix-bot' } }] });
    const client = new GitHubClient({ token: 'token' });

    expect(await client.ensureFork(ref)).toBe('ripplefix-bot');
    expect(mockCreateFork).not.toHaveBeenCalled();
  });

  it('builds the push URL of a repository', () => {
    const client = new GitHubClient({ token: 'token' });

    expect(client.authenticatedRemoteUrl(ref, 'acme')).toBe(
      'https://x-access-token:token@github.com/acme/web.git',
    );
  });

  it('builds the push URL of a GitHub Enterprise install', () => {
    const client = new GitHubClient({ token: 'token' });
    const enterprise: RepoRef = { ...ref, host: 'github.acme.com' };

    expect(client.authenticatedRemoteUrl(enterprise, 'acme')).toBe(
      'https://x-access-token:token@github.acme.com/acme/web.git',
    );
  });

  it('opens a pull request, with labels and reviewers', async () => {
    const client = new GitHubClient({ token: 'token' });

    const opened = await client.openPullRequest({
      ref,
      headBranch: 'ripplefix/auto-fix',
      baseBranch: 'main',
      title: 'title',
      body: 'body',
      labels: ['ripplefix'],
      reviewers: ['alice'],
    });

    expect(mockPullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'acme',
        repo: 'web',
        head: 'acme:ripplefix/auto-fix',
        base: 'main',
        title: 'title',
      }),
    );
    expect(mockAddLabels).toHaveBeenCalledWith(
      expect.objectContaining({ issue_number: 42, labels: ['ripplefix'] }),
    );
    expect(mockRequestReviewers).toHaveBeenCalledWith(
      expect.objectContaining({ pull_number: 42, reviewers: ['alice'] }),
    );
    expect(opened).toEqual({ number: 42, url: 'https://github.com/acme/web/pull/42' });
  });

  it('lists the open pull requests of a branch', async () => {
    const client = new GitHubClient({ token: 'token' });

    const pulls = await client.listOpenPullRequests(ref, 'ripplefix/auto-fix');

    expect(mockPullsList).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'acme', repo: 'web', state: 'open' }),
    );
    expect(pulls[0].state).toBe('open');
    expect(pulls[0].headOwner).toBe('acme');
  });

  it('reads a merged pull request', async () => {
    mockPullsGet.mockResolvedValue({
      data: pullPayload({ state: 'closed', merged: true }),
    });
    const client = new GitHubClient({ token: 'token' });

    const pull = await client.getPullRequest(ref, 42);

    expect(pull.state).toBe('merged');
    expect(pull.merged).toBe(true);
    expect(pull.mergeSha).toBe('merge-sha');
  });

  it('closes and reopens pull requests', async () => {
    const client = new GitHubClient({ token: 'token' });

    await client.setPullRequestState(ref, 42, 'closed');
    await client.setPullRequestState(ref, 42, 'open');

    expect(mockPullsUpdate).toHaveBeenNthCalledWith(1, {
      owner: 'acme',
      repo: 'web',
      pull_number: 42,
      state: 'closed',
    });
    expect(mockPullsUpdate).toHaveBeenNthCalledWith(2, {
      owner: 'acme',
      repo: 'web',
      pull_number: 42,
      state: 'open',
    });
  });

  it('survives a failing label or reviewer request', async () => {
    mockAddLabels.mockRejectedValue(new Error('no labels'));
    mockRequestReviewers.mockRejectedValue(new Error('no reviewers'));
    const client = new GitHubClient({ token: 'token' });

    await expect(client.addLabels(ref, 42, ['ripplefix'])).resolves.toBeUndefined();
    await expect(client.requestReviewers(ref, 42, ['alice'])).resolves.toBeUndefined();
  });

  it('creates and deletes branches', async () => {
    const client = new GitHubClient({ token: 'token' });

    await client.createBranch(ref, 'ripplefix/revert/pr-42', 'head-sha');
    await client.deleteBranch(ref, 'ripplefix/revert/pr-42');

    expect(mockCreateRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      ref: 'refs/heads/ripplefix/revert/pr-42',
      sha: 'head-sha',
    });
    expect(mockDeleteRef).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      ref: 'heads/ripplefix/revert/pr-42',
    });
  });

  it('waits for CI checks', async () => {
    mockListForRef.mockResolvedValue({
      data: { check_runs: [{ status: 'completed', conclusion: 'success' }] },
    });
    const client = new GitHubClient({ token: 'token' });

    expect(await client.waitForCI(ref, 42)).toBe('success');
  });

  it('reports failed CI checks', async () => {
    mockListForRef.mockResolvedValue({
      data: { check_runs: [{ status: 'completed', conclusion: 'failure' }] },
    });
    const client = new GitHubClient({ token: 'token' });

    expect(await client.waitForCI(ref, 42)).toBe('failure');
  });

  it('gives up on CI after the timeout', async () => {
    const client = new GitHubClient({
      token: 'token',
      ciTimeoutMs: 20,
      ciPollIntervalMs: 5,
    });

    expect(await client.waitForCI(ref, 42)).toBe('failure');
  });

  it('lists every repository of an organization through the REST repositories API', async () => {
    mockPaginate.mockResolvedValue([
      {
        owner: { login: 'acme' },
        name: 'web',
        full_name: 'acme/web',
        html_url: 'https://github.com/acme/web',
        clone_url: 'https://github.com/acme/web.git',
        default_branch: 'main',
        language: 'TypeScript',
        private: false,
        archived: false,
        fork: false,
        disabled: false,
        size: 120,
      },
      {
        owner: { login: 'acme' },
        name: 'empty',
        full_name: 'acme/empty',
        html_url: 'https://github.com/acme/empty',
        default_branch: null,
        language: null,
        private: true,
        fork: true,
        size: 0,
      },
    ]);
    const client = new GitHubClient({ token: 'token' });

    const repositories = await client.listOrganizationRepositories('acme');

    expect(mockPaginate).toHaveBeenCalledWith(mockListForOrg, {
      org: 'acme',
      per_page: 100,
      type: 'all',
    });
    expect(repositories).toHaveLength(2);
    expect(repositories[0]).toEqual({
      owner: 'acme',
      name: 'web',
      fullName: 'acme/web',
      htmlUrl: 'https://github.com/acme/web',
      cloneUrl: 'https://github.com/acme/web.git',
      defaultBranch: 'main',
      language: 'TypeScript',
      private: false,
      archived: false,
      fork: false,
      disabled: false,
      size: 120,
    });
    expect(repositories[1]).toEqual(
      expect.objectContaining({
        defaultBranch: 'main',
        language: undefined,
        archived: false,
        disabled: false,
        private: true,
        fork: true,
        size: 0,
      }),
    );
  });
});
