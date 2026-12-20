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

export interface GitLabClientOptions {
  token: string;
  /** The GitLab installation, e.g. https://gitlab.com or https://gitlab.acme.com */
  baseUrl?: string;
  /** How long to wait for pipeline statuses. */
  ciTimeoutMs?: number;
  /** How often pipeline statuses are polled. */
  ciPollIntervalMs?: number;
}

const DEFAULT_BASE_URL = 'https://gitlab.com';
const DEFAULT_CI_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CI_POLL_MS = 10_000;
/** GitLab's Developer role - the lowest level that may push to a project. */
const DEVELOPER_ACCESS_LEVEL = 30;
const TERMINAL_STATUSES = new Set(['success', 'failed', 'canceled', 'skipped']);

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

interface GitLabMergeRequest {
  iid: number;
  web_url: string;
  state: string;
  title?: string;
  created_at?: string;
  source_branch?: string;
  target_branch?: string;
  sha?: string;
  merge_commit_sha?: string | null;
  merged_at?: string | null;
  source_project_id?: number;
}

function toPullRequestInfo(mr: GitLabMergeRequest): PullRequestInfo {
  const merged = Boolean(mr.merged_at);
  return {
    number: mr.iid,
    url: mr.web_url,
    state: merged ? 'merged' : mr.state === 'opened' ? 'open' : 'closed',
    merged,
    mergeSha: mr.merge_commit_sha ?? mr.sha ?? undefined,
    headSha: mr.sha ?? undefined,
    baseRef: mr.target_branch ?? undefined,
    headRef: mr.source_branch ?? undefined,
    title: mr.title ?? undefined,
    createdAt: mr.created_at ?? undefined,
  };
}

/**
 * GitLab through the platform seam.
 *
 * GitLab calls pull requests merge requests; the API is the REST v4 API of
 * the installation, with project paths URL-encoded.
 */
export class GitLabClient implements PlatformClient {
  readonly platform = 'gitlab' as const;

  private readonly http: PlatformHttpClient;
  private readonly host: string;
  private readonly ciTimeoutMs: number;
  private readonly ciPollIntervalMs: number;

  constructor(private readonly options: GitLabClientOptions) {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.host = hostOf(baseUrl);
    this.http = new PlatformHttpClient({ baseUrl: `${baseUrl}/api/v4`, token: options.token });
    this.ciTimeoutMs = options.ciTimeoutMs ?? DEFAULT_CI_TIMEOUT_MS;
    this.ciPollIntervalMs = options.ciPollIntervalMs ?? DEFAULT_CI_POLL_MS;
  }

  /** The URL-encoded project path of a repository. */
  private projectId(ref: RepoRef): string {
    return encodeURIComponent(ref.fullPath);
  }

  async getAuthenticatedUser(): Promise<string> {
    const user = await this.http.request<{ username: string }>({ method: 'GET', url: '/user' });
    return user.username;
  }

  async canPushDirectly(ref: RepoRef): Promise<boolean> {
    try {
      const project = await this.http.request<{
        permissions?: {
          project_access?: { access_level?: number } | null;
          group_access?: { access_level?: number } | null;
        };
      }>({ method: 'GET', url: `/projects/${this.projectId(ref)}` });
      const projectLevel = project.permissions?.project_access?.access_level ?? 0;
      const groupLevel = project.permissions?.group_access?.access_level ?? 0;
      return Math.max(projectLevel, groupLevel) >= DEVELOPER_ACCESS_LEVEL;
    } catch (error) {
      if (isTransientPlatformError(error)) {
        throw pushAccessUnverifiable('GitLab', ref.fullPath, error);
      }
      logger.debug(
        { project: ref.fullPath, error: error instanceof Error ? error.message : error },
        'No direct push access to the GitLab project',
      );
      return false;
    }
  }

  async ensureFork(ref: RepoRef): Promise<string> {
    const user = await this.getAuthenticatedUser();
    try {
      const project = await this.http.request<{
        forked_from_project?: { id: number } | null;
        path_with_namespace?: string;
      }>({ method: 'GET', url: `/projects/${this.projectId(ref)}` });
      if (project.forked_from_project) {
        return namespaceOf(project.path_with_namespace ?? `${user}/${ref.repo}`);
      }
    } catch {
      // Fall through and fork the project.
    }
    const forked = await this.http.request<{ path_with_namespace?: string }>({
      method: 'POST',
      url: `/projects/${this.projectId(ref)}/fork`,
    });
    return namespaceOf(forked.path_with_namespace ?? `${user}/${ref.repo}`);
  }

  authenticatedRemoteUrl(ref: RepoRef, owner: string): string {
    const path = owner ? `${owner}/${ref.repo}` : ref.fullPath;
    return `https://oauth2:${this.options.token}@${this.host}/${path}.git`;
  }

  async openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest> {
    const { ref } = input;
    const mergeRequest = await this.http.request<GitLabMergeRequest>({
      method: 'POST',
      url: `/projects/${this.projectId(ref)}/merge_requests`,
      data: {
        source_branch: input.headBranch,
        target_branch: input.baseBranch,
        title: input.title,
        description: input.body,
      },
    });

    if (input.labels && input.labels.length > 0) {
      await this.addLabels(ref, mergeRequest.iid, input.labels);
    }
    if (input.reviewers && input.reviewers.length > 0) {
      await this.requestReviewers(ref, mergeRequest.iid, input.reviewers);
    }

    return { number: mergeRequest.iid, url: mergeRequest.web_url };
  }

  async listOpenPullRequests(ref: RepoRef, branch?: string): Promise<PullRequestInfo[]> {
    const params: { state: string; per_page: number; source_branch?: string } = {
      state: 'opened',
      per_page: 50,
    };
    if (branch) {
      params.source_branch = branch;
    }
    const mergeRequests = await this.http.request<GitLabMergeRequest[]>({
      method: 'GET',
      url: `/projects/${this.projectId(ref)}/merge_requests`,
      params,
    });
    return mergeRequests.map(mergeRequest => toPullRequestInfo(mergeRequest));
  }

  async getPullRequest(ref: RepoRef, number: number): Promise<PullRequestInfo> {
    const mergeRequest = await this.http.request<GitLabMergeRequest>({
      method: 'GET',
      url: `/projects/${this.projectId(ref)}/merge_requests/${number}`,
    });
    const info = toPullRequestInfo(mergeRequest);
    const sourceOwner = await this.sourceNamespace(ref, mergeRequest.source_project_id);
    return { ...info, headOwner: sourceOwner ?? info.headOwner };
  }

  /** The namespace of the project a merge request comes from, when it is a fork. */
  private async sourceNamespace(
    ref: RepoRef,
    sourceProjectId?: number,
  ): Promise<string | undefined> {
    if (!sourceProjectId) {
      return undefined;
    }
    try {
      const source = await this.http.request<{ path_with_namespace?: string }>({
        method: 'GET',
        url: `/projects/${sourceProjectId}`,
      });
      const namespace = namespaceOf(source.path_with_namespace ?? '');
      return namespace.length > 0 ? namespace : undefined;
    } catch (error) {
      logger.debug(
        {
          project: ref.fullPath,
          sourceProjectId,
          error: error instanceof Error ? error.message : error,
        },
        'Could not resolve the source project of the merge request',
      );
      return undefined;
    }
  }

  async setPullRequestState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void> {
    await this.http.request({
      method: 'PUT',
      url: `/projects/${this.projectId(ref)}/merge_requests/${number}`,
      data: { state_event: state === 'closed' ? 'close' : 'reopen' },
    });
  }

  async addLabels(ref: RepoRef, number: number, labels: string[]): Promise<void> {
    try {
      await this.http.request({
        method: 'PUT',
        url: `/projects/${this.projectId(ref)}/merge_requests/${number}`,
        data: { add_labels: labels.join(',') },
      });
    } catch (error) {
      logger.warn(
        { project: ref.fullPath, mrNumber: number, labels, error },
        'Failed to add labels',
      );
    }
  }

  async requestReviewers(ref: RepoRef, number: number, reviewers: string[]): Promise<void> {
    try {
      await this.http.request({
        method: 'PUT',
        url: `/projects/${this.projectId(ref)}/merge_requests/${number}`,
        data: { reviewer_usernames: reviewers.join(',') },
      });
    } catch (error) {
      logger.warn(
        { project: ref.fullPath, mrNumber: number, reviewers, error },
        'Failed to request reviewers',
      );
    }
  }

  async createBranch(ref: RepoRef, branch: string, sha: string): Promise<void> {
    await this.http.request({
      method: 'POST',
      url: `/projects/${this.projectId(ref)}/repository/branches`,
      data: { branch, ref: sha },
    });
  }

  async deleteBranch(ref: RepoRef, branch: string): Promise<void> {
    await this.http.request({
      method: 'DELETE',
      url: `/projects/${this.projectId(ref)}/repository/branches/${encodeURIComponent(branch)}`,
    });
  }

  async waitForCI(ref: RepoRef, number: number): Promise<CIResult> {
    const mergeRequest = await this.getPullRequest(ref, number);
    const sha = mergeRequest.headSha;
    if (!sha) {
      return 'unsupported';
    }

    const deadline = Date.now() + this.ciTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const statuses = await this.http.request<Array<{ status?: string }>>({
          method: 'GET',
          url: `/projects/${this.projectId(ref)}/repository/commits/${sha}/statuses`,
        });
        if (statuses.length === 0) {
          return 'unsupported';
        }
        const pending = statuses.filter(status => !TERMINAL_STATUSES.has(status.status ?? ''));
        if (pending.length === 0) {
          const failed = statuses.some(
            status => status.status === 'failed' || status.status === 'canceled',
          );
          return failed ? 'failure' : 'success';
        }
      } catch (error) {
        logger.warn({ project: ref.fullPath, mrNumber: number, error }, 'CI status poll failed');
      }
      await delay(this.ciPollIntervalMs);
    }
    logger.warn({ project: ref.fullPath, mrNumber: number }, 'Timed out waiting for CI');
    return 'failure';
  }
}

/** The host of a base URL, lower-cased. */
function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host.toLowerCase();
  } catch {
    return baseUrl.toLowerCase();
  }
}

/** The namespace of a project path: 'group/sub/project' -> 'group/sub'. */
function namespaceOf(pathWithNamespace: string): string {
  const segments = pathWithNamespace.split('/').filter(segment => segment.length > 0);
  return segments.slice(0, -1).join('/');
}
