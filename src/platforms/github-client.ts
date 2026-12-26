import { Octokit } from '@octokit/rest';

import { logger } from '../logger';

import { isTransientPlatformError, platformErrorStatus, pushAccessUnverifiable } from './http';
import type {
  CIResult,
  CreateIssueInput,
  IssueInfo,
  OpenPullRequestInput,
  OpenedPullRequest,
  OrganizationRepository,
  PlatformClient,
  PullRequestInfo,
  RepoRef,
} from './platform';

export interface GitHubClientOptions {
  token: string;
  /** The API base URL. GitHub Enterprise Server installs use https://host/api/v3. */
  baseUrl?: string;
  /** How long to wait for CI checks. */
  ciTimeoutMs?: number;
  /** How often CI checks are polled. */
  ciPollIntervalMs?: number;
  /** Base delay between retries of a transient push-access probe failure. */
  retryDelayMs?: number;
}

const DEFAULT_CI_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CI_POLL_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 1000;
const PUSH_ACCESS_ATTEMPTS = 3;
const RATE_LIMIT_PATTERN = /\brate limit\b/i;

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * GitHub reports primary and secondary rate limits as a 403 with a rate-limit
 * message; Octokit wraps network errors as a 500. Neither says anything about
 * push access, so both are transient.
 */
function isTransientGitHubError(error: unknown): boolean {
  return RATE_LIMIT_PATTERN.test(errorMessage(error)) || isTransientPlatformError(error);
}

/**
 * Only a non-rate-limit 403 or a 404 from the permission endpoint is GitHub
 * answering that the authenticated user may not push directly (or cannot see
 * the repository). Everything else is a failure to ask, not a "no".
 */
function isNoDirectAccessAnswer(error: unknown): boolean {
  if (isTransientGitHubError(error)) {
    return false;
  }
  const status = platformErrorStatus(error);
  return status === 403 || status === 404;
}

/** The API base URL of a GitHub installation. */
export function githubApiBaseUrl(baseUrl?: string): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  const trimmed = baseUrl.replace(/\/+$/, '');
  if (trimmed.endsWith('/api/v3')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${trimmed}/api/v3`;
    }
  } catch {
    return trimmed;
  }
  return trimmed;
}

interface PullPayload {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  head: { sha: string; ref: string; repo?: { name: string; owner: { login: string } } | null };
  base: { ref: string };
  title?: string;
  created_at?: string;
}

function toPullRequestInfo(pull: PullPayload): PullRequestInfo {
  const merged = pull.merged === true;
  return {
    number: pull.number,
    url: pull.html_url,
    state: merged ? 'merged' : pull.state === 'open' ? 'open' : 'closed',
    merged,
    mergeSha: pull.merge_commit_sha ?? undefined,
    headSha: pull.head.sha,
    baseRef: pull.base.ref,
    headRef: pull.head.ref,
    headOwner: pull.head.repo?.owner?.login,
    headRepo: pull.head.repo?.name,
    title: pull.title,
    createdAt: pull.created_at,
  };
}

/**
 * GitHub (and GitHub Enterprise) through the platform seam.
 *
 * The only difference between github.com and an Enterprise install is the
 * API base URL, so one implementation covers both.
 */
export class GitHubClient implements PlatformClient {
  readonly platform = 'github' as const;

  private readonly octokit: Octokit;
  private readonly ciTimeoutMs: number;
  private readonly ciPollIntervalMs: number;
  private readonly retryDelayMs: number;

  constructor(private readonly options: GitHubClientOptions) {
    const baseUrl = githubApiBaseUrl(options.baseUrl);
    this.octokit = new Octokit({
      auth: options.token,
      userAgent: 'Ripplefix/1.0',
      ...(baseUrl ? { baseUrl } : {}),
    });
    this.ciTimeoutMs = options.ciTimeoutMs ?? DEFAULT_CI_TIMEOUT_MS;
    this.ciPollIntervalMs = options.ciPollIntervalMs ?? DEFAULT_CI_POLL_MS;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  async getAuthenticatedUser(): Promise<string> {
    const { data } = await this.octokit.users.getAuthenticated();
    return data.login;
  }

  async canPushDirectly(ref: RepoRef): Promise<boolean> {
    const probe = async (): Promise<boolean> => {
      const user = await this.getAuthenticatedUser();
      try {
        const { data } = await this.octokit.repos.getCollaboratorPermissionLevel({
          owner: ref.owner,
          repo: ref.repo,
          username: user,
        });
        return data.permission === 'admin' || data.permission === 'write';
      } catch (error) {
        if (isNoDirectAccessAnswer(error)) {
          logger.debug(
            { owner: ref.owner, repo: ref.repo, error: errorMessage(error) },
            'No direct write access to the repository',
          );
          return false;
        }
        throw error;
      }
    };

    let lastError: unknown;
    for (let attempt = 1; attempt <= PUSH_ACCESS_ATTEMPTS; attempt++) {
      try {
        return await probe();
      } catch (error) {
        lastError = error;
        if (!isTransientGitHubError(error) || attempt === PUSH_ACCESS_ATTEMPTS) {
          break;
        }
        logger.warn(
          { owner: ref.owner, repo: ref.repo, attempt, error: errorMessage(error) },
          'Could not check push access; retrying',
        );
        await delay(attempt * this.retryDelayMs);
      }
    }

    throw pushAccessUnverifiable('GitHub', ref.fullPath, lastError);
  }

  async ensureFork(ref: RepoRef): Promise<string> {
    const username = await this.getAuthenticatedUser();
    try {
      const { data: forks } = await this.octokit.repos.listForks({
        owner: ref.owner,
        repo: ref.repo,
        sort: 'newest',
        per_page: 1,
      });
      const first = forks[0];
      if (first && first.owner.login === username) {
        return username;
      }
    } catch {
      // Fall through and create the fork.
    }
    await this.octokit.repos.createFork({ owner: ref.owner, repo: ref.repo });
    await delay(2000);
    return username;
  }

  authenticatedRemoteUrl(ref: RepoRef, owner: string): string {
    const path = owner ? `${owner}/${ref.repo}` : ref.fullPath;
    return `https://x-access-token:${this.options.token}@${ref.host}/${path}.git`;
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest> {
    const { ref } = input;
    const headOwner = input.headOwner ?? ref.owner;
    const { data } = await this.octokit.pulls.create({
      owner: ref.owner,
      repo: ref.repo,
      title: input.title,
      body: input.body,
      head: `${headOwner}:${input.headBranch}`,
      base: input.baseBranch,
      draft: input.draft ?? false,
      maintainer_can_modify: true,
    });

    if (input.labels && input.labels.length > 0) {
      await this.addLabels(ref, data.number, input.labels);
    }
    if (input.reviewers && input.reviewers.length > 0) {
      await this.requestReviewers(ref, data.number, input.reviewers);
    }

    return { number: data.number, url: data.html_url };
  }

  async listOpenPullRequests(ref: RepoRef, branch?: string): Promise<PullRequestInfo[]> {
    const params: {
      owner: string;
      repo: string;
      state: 'open';
      per_page: number;
      head?: string;
    } = { owner: ref.owner, repo: ref.repo, state: 'open', per_page: 50 };
    if (branch) {
      params.head = `${ref.owner}:${branch}`;
    }
    const { data } = await this.octokit.pulls.list(params);
    return data.map(pull => toPullRequestInfo(pull));
  }

  async getPullRequest(ref: RepoRef, number: number): Promise<PullRequestInfo> {
    const { data } = await this.octokit.pulls.get({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: number,
    });
    return toPullRequestInfo(data);
  }

  async setPullRequestState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void> {
    await this.octokit.pulls.update({
      owner: ref.owner,
      repo: ref.repo,
      pull_number: number,
      state,
    });
  }

  async addLabels(ref: RepoRef, number: number, labels: string[]): Promise<void> {
    try {
      await this.octokit.issues.addLabels({
        owner: ref.owner,
        repo: ref.repo,
        issue_number: number,
        labels,
      });
    } catch (error) {
      logger.warn(
        { owner: ref.owner, repo: ref.repo, prNumber: number, error },
        'Failed to add labels',
      );
    }
  }

  async requestReviewers(ref: RepoRef, number: number, reviewers: string[]): Promise<void> {
    try {
      await this.octokit.pulls.requestReviewers({
        owner: ref.owner,
        repo: ref.repo,
        pull_number: number,
        reviewers,
      });
    } catch (error) {
      logger.warn(
        { owner: ref.owner, repo: ref.repo, prNumber: number, reviewers, error },
        'Failed to request reviewers',
      );
    }
  }

  async createBranch(ref: RepoRef, branch: string, sha: string): Promise<void> {
    await this.octokit.git.createRef({
      owner: ref.owner,
      repo: ref.repo,
      ref: `refs/heads/${branch}`,
      sha,
    });
  }

  async deleteBranch(ref: RepoRef, branch: string): Promise<void> {
    await this.octokit.git.deleteRef({
      owner: ref.owner,
      repo: ref.repo,
      ref: `heads/${branch}`,
    });
  }

  async createIssue(input: CreateIssueInput): Promise<IssueInfo> {
    const { data } = await this.octokit.issues.create({
      owner: input.ref.owner,
      repo: input.ref.repo,
      title: input.title,
      body: input.body,
      labels: input.labels,
    });
    return {
      number: data.number,
      url: data.html_url,
      state: data.state === 'closed' ? 'closed' : 'open',
    };
  }

  async commentOnIssue(ref: RepoRef, number: number, body: string): Promise<void> {
    await this.octokit.issues.createComment({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: number,
      body,
    });
  }

  async setIssueState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void> {
    await this.octokit.issues.update({
      owner: ref.owner,
      repo: ref.repo,
      issue_number: number,
      state,
    });
  }

  /**
   * Every repository of an organization the token can read, across all pages.
   * This is the REST repositories API (5,000 requests/hour), not code search.
   */
  async listOrganizationRepositories(org: string): Promise<OrganizationRepository[]> {
    const repositories = await this.octokit.paginate(this.octokit.repos.listForOrg, {
      org,
      per_page: 100,
      type: 'all',
    });
    return repositories.map(repository => ({
      owner: repository.owner.login,
      name: repository.name,
      fullName: repository.full_name,
      htmlUrl: repository.html_url,
      cloneUrl: repository.clone_url,
      defaultBranch: repository.default_branch ?? 'main',
      language: repository.language ?? undefined,
      private: repository.private,
      archived: repository.archived ?? false,
      fork: repository.fork,
      disabled: repository.disabled ?? false,
      size: repository.size,
    }));
  }

  async waitForCI(ref: RepoRef, number: number): Promise<CIResult> {
    const deadline = Date.now() + this.ciTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const { data: checks } = await this.octokit.checks.listForRef({
          owner: ref.owner,
          repo: ref.repo,
          ref: `pull/${number}/head`,
        });
        if (
          checks.check_runs.length > 0 &&
          checks.check_runs.every(run => run.status === 'completed')
        ) {
          const allPassed = checks.check_runs.every(run => run.conclusion === 'success');
          return allPassed ? 'success' : 'failure';
        }
      } catch (error) {
        logger.warn(
          { owner: ref.owner, repo: ref.repo, prNumber: number, error },
          'CI check poll failed',
        );
      }
      await delay(this.ciPollIntervalMs);
    }
    logger.warn({ owner: ref.owner, repo: ref.repo, prNumber: number }, 'Timed out waiting for CI');
    return 'failure';
  }
}
