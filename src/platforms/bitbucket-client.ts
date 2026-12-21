import { logger } from '../logger';

import { PlatformHttpClient, isTransientPlatformError, pushAccessUnverifiable } from './http';
import type {
  CIResult,
  OpenPullRequestInput,
  OpenedPullRequest,
  PlatformClient,
  PullRequestInfo,
  RepoRef,
} from './platform';

export interface BitbucketClientOptions {
  token: string;
  /** The Bitbucket username the token belongs to - app passwords need one. */
  username: string;
  /** The API base URL. Bitbucket Cloud uses https://api.bitbucket.org/2.0. */
  baseUrl?: string;
  /** How long to wait for build statuses. */
  ciTimeoutMs?: number;
  /** How often build statuses are polled. */
  ciPollIntervalMs?: number;
}

const DEFAULT_BASE_URL = 'https://api.bitbucket.org/2.0';
const DEFAULT_CI_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CI_POLL_MS = 10_000;
const TERMINAL_STATES = new Set(['SUCCESSFUL', 'FAILED', 'STOPPED']);

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

interface BitbucketPullRequest {
  id: number;
  state: string;
  title?: string;
  created_on?: string;
  merge_commit?: { hash?: string } | null;
  source?: { branch?: { name?: string }; commit?: { hash?: string } };
  destination?: { branch?: { name?: string } };
  links?: { html?: { href?: string } };
}

function toPullRequestInfo(pr: BitbucketPullRequest): PullRequestInfo {
  const merged = pr.state === 'MERGED';
  return {
    number: pr.id,
    url: pr.links?.html?.href ?? '',
    state: merged ? 'merged' : pr.state === 'OPEN' ? 'open' : 'closed',
    merged,
    mergeSha: pr.merge_commit?.hash ?? undefined,
    headSha: pr.source?.commit?.hash ?? undefined,
    baseRef: pr.destination?.branch?.name ?? undefined,
    headRef: pr.source?.branch?.name ?? undefined,
    title: pr.title ?? undefined,
    createdAt: pr.created_on ?? undefined,
  };
}

/**
 * Bitbucket Cloud through the platform seam.
 *
 * Bitbucket authenticates with a username and an app password, and its pull
 * requests are closed by declining them - there is no API call that reopens
 * a declined pull request.
 */
export class BitbucketClient implements PlatformClient {
  readonly platform = 'bitbucket' as const;

  private readonly http: PlatformHttpClient;
  private readonly ciTimeoutMs: number;
  private readonly ciPollIntervalMs: number;

  constructor(private readonly options: BitbucketClientOptions) {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.http = new PlatformHttpClient({
      baseUrl,
      auth: { username: options.username, password: options.token },
    });
    this.ciTimeoutMs = options.ciTimeoutMs ?? DEFAULT_CI_TIMEOUT_MS;
    this.ciPollIntervalMs = options.ciPollIntervalMs ?? DEFAULT_CI_POLL_MS;
  }

  /** The repository path of a workspace repository. */
  private repoPath(ref: RepoRef): string {
    return `/repositories/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`;
  }

  async getAuthenticatedUser(): Promise<string> {
    const user = await this.http.request<{ username?: string }>({ method: 'GET', url: '/user' });
    return user.username ?? this.options.username;
  }

  async canPushDirectly(ref: RepoRef): Promise<boolean> {
    try {
      const member = await this.http.request<{ permission?: string }>({
        method: 'GET',
        url: `/workspaces/${encodeURIComponent(ref.owner)}/members/${encodeURIComponent(this.options.username)}`,
      });
      // A workspace member may push, unless the role is read-only.
      return member.permission !== 'member';
    } catch (error) {
      if (isTransientPlatformError(error)) {
        throw pushAccessUnverifiable('Bitbucket', ref.fullPath, error);
      }
      logger.debug(
        { workspace: ref.owner, error: error instanceof Error ? error.message : error },
        'No write access to the Bitbucket workspace',
      );
      return false;
    }
  }

  async ensureFork(ref: RepoRef): Promise<string> {
    const forked = await this.http.request<{ owner?: { username?: string } }>({
      method: 'POST',
      url: `${this.repoPath(ref)}/forks`,
    });
    return forked.owner?.username ?? this.options.username;
  }

  authenticatedRemoteUrl(ref: RepoRef, owner: string): string {
    const path = owner ? `${owner}/${ref.repo}` : ref.fullPath;
    return `https://${this.options.username}:${this.options.token}@${ref.host}/${path}.git`;
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest> {
    const { ref } = input;
    const pullRequest = await this.http.request<BitbucketPullRequest>({
      method: 'POST',
      url: `${this.repoPath(ref)}/pullrequests`,
      data: {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.headBranch } },
        destination: { branch: { name: input.baseBranch } },
        close_source_branch: false,
      },
    });

    if (input.labels && input.labels.length > 0) {
      await this.addLabels(ref, pullRequest.id, input.labels);
    }
    if (input.reviewers && input.reviewers.length > 0) {
      await this.requestReviewers(ref, pullRequest.id, input.reviewers);
    }

    return {
      number: pullRequest.id,
      url: pullRequest.links?.html?.href ?? '',
    };
  }

  async listOpenPullRequests(ref: RepoRef, branch?: string): Promise<PullRequestInfo[]> {
    const params: { state: string; pagelen: number; q?: string } = {
      state: 'OPEN',
      pagelen: 50,
    };
    if (branch) {
      params.q = `source.branch.name = "${branch}"`;
    }
    const pullRequests = await this.http.request<{ values?: BitbucketPullRequest[] }>({
      method: 'GET',
      url: `${this.repoPath(ref)}/pullrequests`,
      params,
    });
    return (pullRequests.values ?? []).map(pullRequest => toPullRequestInfo(pullRequest));
  }

  async getPullRequest(ref: RepoRef, number: number): Promise<PullRequestInfo> {
    const pullRequest = await this.http.request<BitbucketPullRequest>({
      method: 'GET',
      url: `${this.repoPath(ref)}/pullrequests/${number}`,
    });
    return toPullRequestInfo(pullRequest);
  }

  async setPullRequestState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void> {
    if (state === 'open') {
      throw new Error(
        'Bitbucket Cloud cannot reopen a declined pull request through the API; reopen it in the browser.',
      );
    }
    await this.http.request({
      method: 'POST',
      url: `${this.repoPath(ref)}/pullrequests/${number}/decline`,
    });
  }

  addLabels(ref: RepoRef, number: number, labels: string[]): Promise<void> {
    // Bitbucket Cloud pull requests have no labels; say so instead of failing.
    logger.warn(
      { repo: ref.fullPath, prNumber: number, labels },
      'Bitbucket Cloud pull requests do not support labels',
    );
    return Promise.resolve();
  }

  async requestReviewers(ref: RepoRef, number: number, reviewers: string[]): Promise<void> {
    try {
      await this.http.request({
        method: 'POST',
        url: `${this.repoPath(ref)}/pullrequests/${number}/reviewers`,
        data: { users: reviewers.map(username => ({ username })) },
      });
    } catch (error) {
      logger.warn(
        {
          repo: ref.fullPath,
          prNumber: number,
          reviewers,
          error: error instanceof Error ? error.message : error,
        },
        'Failed to request reviewers',
      );
    }
  }

  async createBranch(ref: RepoRef, branch: string, sha: string): Promise<void> {
    await this.http.request({
      method: 'POST',
      url: `${this.repoPath(ref)}/refs`,
      data: { name: branch, target: { hash: sha } },
    });
  }

  async deleteBranch(ref: RepoRef, branch: string): Promise<void> {
    await this.http.request({
      method: 'DELETE',
      url: `${this.repoPath(ref)}/refs/branches/${encodeURIComponent(branch)}`,
    });
  }

  async waitForCI(ref: RepoRef, number: number): Promise<CIResult> {
    const pullRequest = await this.getPullRequest(ref, number);
    const sha = pullRequest.headSha;
    if (!sha) {
      return 'unsupported';
    }

    const deadline = Date.now() + this.ciTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const statuses = await this.http.request<{ values?: Array<{ state?: string }> }>({
          method: 'GET',
          url: `${this.repoPath(ref)}/commit/${sha}/statuses`,
        });
        const values = statuses.values ?? [];
        if (values.length === 0) {
          return 'unsupported';
        }
        const pending = values.filter(status => !TERMINAL_STATES.has(status.state ?? ''));
        if (pending.length === 0) {
          const failed = values.some(status => status.state !== 'SUCCESSFUL');
          return failed ? 'failure' : 'success';
        }
      } catch (error) {
        logger.warn(
          {
            repo: ref.fullPath,
            prNumber: number,
            error: error instanceof Error ? error.message : error,
          },
          'Build status poll failed',
        );
      }
      await delay(this.ciPollIntervalMs);
    }
    logger.warn({ repo: ref.fullPath, prNumber: number }, 'Timed out waiting for CI');
    return 'failure';
  }
}
