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

/** The REST API version the client speaks. */
const API_VERSION = '7.1';
/** The preview version the fork and identity APIs need. */
const PREVIEW_API_VERSION = '7.1-preview.1';
/** The object id Azure DevOps uses for 'this ref does not exist'. */
const ZERO_SHA = '0000000000000000000000000000000000000000';
const DEFAULT_CI_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CI_POLL_MS = 10_000;

export interface AzureDevOpsClientOptions {
  token: string;
  /** The host the organization lives on, e.g. dev.azure.com. */
  host: string;
  /** The organization (or collection) the repository lives in. */
  organization?: string;
  /** The project the repository lives in. */
  project?: string;
  /** How long to wait for the pipeline. */
  ciTimeoutMs?: number;
  /** How often the pipeline status is polled. */
  ciPollIntervalMs?: number;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

/** Encode a path, keeping its separators intact. */
function encodePath(path: string): string {
  return path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

/** The branch of a fully qualified ref, e.g. 'refs/heads/main' -> 'main'. */
function branchOf(refName?: string): string | undefined {
  if (!refName) {
    return undefined;
  }
  return refName.replace(/^refs\/heads\//, '');
}

interface AzureRepository {
  id: string;
  name: string;
  defaultBranch?: string;
  webUrl?: string;
  remoteUrl?: string;
  project?: { id?: string; name?: string };
  permissions?: { pull?: boolean; push?: boolean; admin?: boolean };
}

interface AzurePullRequest {
  pullRequestId: number;
  status?: string;
  title?: string;
  description?: string;
  creationDate?: string;
  sourceRefName?: string;
  targetRefName?: string;
  lastMergeSourceCommit?: { commitId?: string };
  lastMergeTargetCommit?: { commitId?: string };
  lastMergeCommit?: { commitId?: string };
  repository?: { id?: string; name?: string };
  targetRepository?: { id?: string; name?: string };
}

interface AzureIdentity {
  id?: string;
  displayName?: string;
  uniqueName?: string;
}

function toPullRequestInfo(pullRequest: AzurePullRequest, url: string): PullRequestInfo {
  const merged = pullRequest.status === 'completed';
  const state = merged ? 'merged' : pullRequest.status === 'active' ? 'open' : 'closed';
  return {
    number: pullRequest.pullRequestId,
    url,
    state,
    merged,
    mergeSha:
      pullRequest.lastMergeCommit?.commitId ??
      pullRequest.lastMergeSourceCommit?.commitId ??
      undefined,
    headSha: pullRequest.lastMergeSourceCommit?.commitId ?? undefined,
    baseRef: branchOf(pullRequest.targetRefName),
    headRef: branchOf(pullRequest.sourceRefName),
    headRepo: pullRequest.repository?.name,
    title: pullRequest.title,
    createdAt: pullRequest.creationDate,
  };
}

/**
 * Azure DevOps through the platform seam.
 *
 * Azure DevOps is organized as organization -> project -> repository, and the
 * REST API is scoped to the project. A personal access token is sent as a
 * bearer token; the same REST surface serves Azure DevOps Services
 * (dev.azure.com) and Azure DevOps Server (on-premise).
 *
 * Two limits are reported honestly instead of hidden: Azure DevOps pull
 * requests have no labels, and reviewers are Azure identities, so a reviewer
 * name that cannot be resolved to an identity is skipped.
 */
export class AzureDevOpsClient implements PlatformClient {
  readonly platform = 'azuredevops' as const;

  private readonly http: PlatformHttpClient;
  private readonly ciTimeoutMs: number;
  private readonly ciPollIntervalMs: number;

  constructor(private readonly options: AzureDevOpsClientOptions) {
    this.http = new PlatformHttpClient({ baseUrl: '', bearerToken: options.token });
    this.ciTimeoutMs = options.ciTimeoutMs ?? DEFAULT_CI_TIMEOUT_MS;
    this.ciPollIntervalMs = options.ciPollIntervalMs ?? DEFAULT_CI_POLL_MS;
  }

  // ──────────────────────────────────────────────
  // URLS
  // ──────────────────────────────────────────────

  /** The organization (or collection) a repository lives in. */
  private organizationUrl(ref?: RepoRef): string {
    const host = ref?.host ?? this.options.host;
    const organization = ref?.organization ?? this.options.organization ?? '';
    return organization === '' ? `https://${host}` : `https://${host}/${encodePath(organization)}`;
  }

  /** The project-scoped REST API of a repository. */
  private apiUrl(ref: RepoRef): string {
    return `${this.organizationUrl(ref)}/${encodePath(ref.owner)}/_apis`;
  }

  /** The Git REST path of a repository. */
  private repositoryPath(ref: RepoRef): string {
    return `/git/repositories/${encodeURIComponent(ref.repo)}`;
  }

  /** The web URL of a pull request. */
  private pullRequestUrl(ref: RepoRef, number: number): string {
    const path = [
      this.organizationOf(ref),
      ref.owner,
      '_git',
      ref.repo,
      'pullrequest',
      String(number),
    ]
      .filter(segment => segment !== '')
      .join('/');
    return `https://${ref.host}/${path}`;
  }

  /** The organization of a repository, as a path segment. */
  private organizationOf(ref: RepoRef): string {
    return ref.organization ?? this.options.organization ?? '';
  }

  // ──────────────────────────────────────────────
  // REPOSITORY
  // ──────────────────────────────────────────────

  /** The repository as Azure DevOps knows it. */
  private repository(ref: RepoRef): Promise<AzureRepository> {
    return this.http.request<AzureRepository>({
      method: 'GET',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}?includePermissions=true&api-version=${API_VERSION}`,
    });
  }

  async getAuthenticatedUser(): Promise<string> {
    const profile = await this.http.request<AzureIdentity>({
      method: 'GET',
      url: `${this.organizationUrl()}/_apis/profile/profiles/me?api-version=${PREVIEW_API_VERSION}`,
    });
    return profile.uniqueName ?? profile.displayName ?? '';
  }

  async canPushDirectly(ref: RepoRef): Promise<boolean> {
    try {
      const repository = await this.repository(ref);
      return repository.permissions?.push === true;
    } catch (error) {
      if (isTransientPlatformError(error)) {
        throw pushAccessUnverifiable('Azure DevOps', ref.fullPath, error);
      }
      logger.debug(
        { repo: ref.fullPath, error: error instanceof Error ? error.message : error },
        'No direct write access to the Azure DevOps repository',
      );
      return false;
    }
  }

  async ensureFork(ref: RepoRef): Promise<string> {
    const parent = await this.repository(ref);
    const project = parent.project?.name ?? ref.owner;
    const forkName = `${ref.repo}-fork`;
    const fork = await this.http.request<{ repository?: AzureRepository }>({
      method: 'POST',
      url: `${this.organizationUrl(ref)}/_apis/code/repositories/${parent.id}/fork?api-version=${PREVIEW_API_VERSION}`,
      data: { name: forkName, project: { name: project } },
    });
    const forkProject = fork.repository?.project?.name ?? project;
    return `${forkProject}/${fork.repository?.name ?? forkName}`;
  }

  authenticatedRemoteUrl(ref: RepoRef, owner: string): string {
    const path =
      owner === '' || owner === ref.owner
        ? ref.fullPath
        : `${this.organizationOf(ref)}/${owner.replace('/', '/_git/')}`;
    return `https://${this.options.token}@${ref.host}/${path}`;
  }

  // ──────────────────────────────────────────────
  // PULL REQUESTS
  // ──────────────────────────────────────────────

  async openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest> {
    const { ref } = input;
    const source = await this.sourceRepository(ref, input.headOwner);
    const pullRequest = await this.http.request<AzurePullRequest>({
      method: 'POST',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/pullrequests?api-version=${API_VERSION}`,
      data: {
        sourceRefName: `refs/heads/${input.headBranch}`,
        targetRefName: `refs/heads/${input.baseBranch}`,
        title: input.title,
        description: input.body,
        isDraft: input.draft ?? false,
        ...(source ? { repository: { id: source.id, name: source.name } } : {}),
      },
    });

    if (input.labels && input.labels.length > 0) {
      await this.addLabels(ref, pullRequest.pullRequestId, input.labels);
    }
    if (input.reviewers && input.reviewers.length > 0) {
      await this.requestReviewers(ref, pullRequest.pullRequestId, input.reviewers);
    }

    return {
      number: pullRequest.pullRequestId,
      url: this.pullRequestUrl(ref, pullRequest.pullRequestId),
    };
  }

  async listOpenPullRequests(ref: RepoRef, branch?: string): Promise<PullRequestInfo[]> {
    const params: Record<string, string> = {
      'searchCriteria.status': 'active',
      'api-version': API_VERSION,
    };
    if (branch) {
      params['searchCriteria.sourceRefName'] = `refs/heads/${branch}`;
    }
    const response = await this.http.request<{ value?: AzurePullRequest[] }>({
      method: 'GET',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/pullrequests`,
      params,
    });
    return (response.value ?? []).map(pullRequest =>
      toPullRequestInfo(pullRequest, this.pullRequestUrl(ref, pullRequest.pullRequestId)),
    );
  }

  async getPullRequest(ref: RepoRef, number: number): Promise<PullRequestInfo> {
    const pullRequest = await this.http.request<AzurePullRequest>({
      method: 'GET',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/pullrequests/${number}?api-version=${API_VERSION}`,
    });
    return toPullRequestInfo(pullRequest, this.pullRequestUrl(ref, pullRequest.pullRequestId));
  }

  async setPullRequestState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void> {
    await this.http.request({
      method: 'PATCH',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/pullrequests/${number}?api-version=${API_VERSION}`,
      data: { status: state === 'open' ? 'active' : 'abandoned' },
    });
  }

  addLabels(ref: RepoRef, number: number, labels: string[]): Promise<void> {
    // Azure DevOps pull requests have no labels; say so instead of failing.
    logger.warn(
      { repo: ref.fullPath, prNumber: number, labels },
      'Azure DevOps pull requests do not support labels',
    );
    return Promise.resolve();
  }

  async requestReviewers(ref: RepoRef, number: number, reviewers: string[]): Promise<void> {
    try {
      const identities = await this.resolveIdentities(ref, reviewers);
      if (identities.length === 0) {
        logger.warn(
          { repo: ref.fullPath, prNumber: number, reviewers },
          'No Azure DevOps identity matched the reviewers; none were asked for',
        );
        return;
      }
      await this.http.request({
        method: 'POST',
        url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/pullrequests/${number}/reviewers?api-version=${API_VERSION}`,
        data: identities.map(id => ({ id })),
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

  // ──────────────────────────────────────────────
  // BRANCHES
  // ──────────────────────────────────────────────

  async createBranch(ref: RepoRef, branch: string, sha: string): Promise<void> {
    await this.http.request({
      method: 'POST',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/refs?api-version=${API_VERSION}`,
      data: [{ name: `refs/heads/${branch}`, oldObjectId: ZERO_SHA, newObjectId: sha }],
    });
  }

  async deleteBranch(ref: RepoRef, branch: string): Promise<void> {
    const name = `refs/heads/${branch}`;
    const refs = await this.http.request<{ value?: Array<{ name?: string; objectId?: string }> }>({
      method: 'GET',
      url: `${this.apiUrl(ref)}/git/refs?api-version=${API_VERSION}`,
      params: { filter: `heads/${branch}` },
    });
    const current = (refs.value ?? []).find(ref2 => ref2.name === name);
    await this.http.request({
      method: 'PATCH',
      url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/refs?api-version=${API_VERSION}`,
      data: [
        {
          name,
          oldObjectId: current?.objectId ?? ZERO_SHA,
          newObjectId: ZERO_SHA,
        },
      ],
    });
  }

  // ──────────────────────────────────────────────
  // CI
  // ──────────────────────────────────────────────

  async waitForCI(ref: RepoRef, number: number): Promise<CIResult> {
    const pullRequest = await this.getPullRequest(ref, number);
    const sha = pullRequest.headSha;
    if (!sha) {
      return 'unsupported';
    }

    const deadline = Date.now() + this.ciTimeoutMs;
    while (Date.now() < deadline) {
      try {
        const statuses = await this.http.request<{ value?: Array<{ state?: string }> }>({
          method: 'GET',
          url: `${this.apiUrl(ref)}${this.repositoryPath(ref)}/commits/${sha}/statuses?api-version=${API_VERSION}`,
        });
        const values = statuses.value ?? [];
        if (values.length === 0) {
          return 'unsupported';
        }
        if (values.some(status => status.state === 'failed' || status.state === 'error')) {
          return 'failure';
        }
        if (values.every(status => status.state === 'succeeded')) {
          return 'success';
        }
      } catch (error) {
        logger.warn(
          {
            repo: ref.fullPath,
            prNumber: number,
            error: error instanceof Error ? error.message : error,
          },
          'Azure DevOps status poll failed',
        );
      }
      await delay(this.ciPollIntervalMs);
    }
    logger.warn({ repo: ref.fullPath, prNumber: number }, 'Timed out waiting for CI');
    return 'failure';
  }

  // ──────────────────────────────────────────────
  // HELPERS
  // ──────────────────────────────────────────────

  /**
   * The repository a pull request's source branch lives in.
   *
   * Without a fork the source is the target repository itself; with a fork it
   * is the forked repository, looked up in the organization by name.
   */
  private async sourceRepository(
    ref: RepoRef,
    headOwner?: string,
  ): Promise<AzureRepository | undefined> {
    if (!headOwner || headOwner === ref.owner) {
      return undefined;
    }
    const [project, name] = headOwner.split('/');
    if (!project || !name) {
      return undefined;
    }
    const repositories = await this.http.request<{ value?: AzureRepository[] }>({
      method: 'GET',
      url: `${this.organizationUrl(ref)}/_apis/git/repositories?api-version=${API_VERSION}`,
    });
    return (repositories.value ?? []).find(
      repository => repository.name === name && repository.project?.name === project,
    );
  }

  /** The Azure DevOps identity ids of the named reviewers. */
  private async resolveIdentities(ref: RepoRef, reviewers: string[]): Promise<string[]> {
    const identities: string[] = [];
    for (const reviewer of reviewers) {
      const name = reviewer.replace(/^@/, '');
      const response = await this.http.request<{ value?: AzureIdentity[] }>({
        method: 'GET',
        url: `${this.organizationUrl(ref)}/_apis/identities?api-version=${PREVIEW_API_VERSION}`,
        params: { searchFilter: 'General', filterValue: name },
      });
      const identity = (response.value ?? []).find(
        candidate =>
          candidate.uniqueName?.toLowerCase() === name.toLowerCase() ||
          candidate.displayName?.toLowerCase() === name.toLowerCase(),
      );
      if (identity?.id) {
        identities.push(identity.id);
      } else {
        logger.warn(
          { repo: ref.fullPath, reviewer: name },
          'No Azure DevOps identity matches the reviewer',
        );
      }
    }
    return identities;
  }
}
