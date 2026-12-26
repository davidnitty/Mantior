/**
 * The platform seam.
 *
 * Everything Ripplefix does on a code-hosting platform goes through this
 * interface: opening pull requests, inspecting them, closing them, pushing
 * branches, labels and reviewers. The GitHub implementation came first;
 * GitLab, Bitbucket and Azure DevOps plug into the same contract.
 */

export type PlatformKind = 'github' | 'gitlab' | 'bitbucket' | 'azuredevops';

/** One repository of an organization, as returned by the platform's listing API. */
export interface OrganizationRepository {
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  cloneUrl?: string;
  defaultBranch: string;
  language?: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
  disabled?: boolean;
  /** Repository size in kilobytes, when the platform reports it. */
  size?: number;
}

/** A repository, resolved from a consumer's repository URL. */
export interface RepoRef {
  platform: PlatformKind;
  /** The host the repository lives on: github.com, gitlab.acme.com, ... */
  host: string;
  /** The namespace path: 'acme' on GitHub, 'group/subgroup' on GitLab. */
  owner: string;
  /** The repository name. */
  repo: string;
  /** The full path, namespaces included: 'group/subgroup/project'. */
  fullPath: string;
  /**
   * The organization or collection a repository lives in, on the platforms
   * that have one. Azure DevOps is scoped to an organization and a project.
   */
  organization?: string;
}

export type PullRequestState = 'open' | 'closed' | 'merged';

/** The live state of a pull request (a merge request on GitLab). */
export interface PullRequestInfo {
  number: number;
  url: string;
  state: PullRequestState;
  merged: boolean;
  /** The commit that merged the change, when it was merged. */
  mergeSha?: string;
  /** The commit at the head of the change. */
  headSha?: string;
  /** The branch the change targets. */
  baseRef?: string;
  /** The branch the change comes from. */
  headRef?: string;
  /** The namespace the head branch lives in - a fork owner, when pushed to one. */
  headOwner?: string;
  /** The repository the head branch lives in. */
  headRepo?: string;
  title?: string;
  createdAt?: string;
}

export interface OpenPullRequestInput {
  ref: RepoRef;
  headBranch: string;
  /** The namespace the head branch lives in - a fork owner, when pushed to one. */
  headOwner?: string;
  baseBranch: string;
  title: string;
  body: string;
  labels?: string[];
  reviewers?: string[];
  draft?: boolean;
}

export interface OpenedPullRequest {
  number: number;
  url: string;
}

/** A tracking issue on the platform. */
export interface IssueInfo {
  number: number;
  url: string;
  state: 'open' | 'closed';
}

export interface CreateIssueInput {
  ref: RepoRef;
  title: string;
  body: string;
  labels?: string[];
}

/** How a repository is resolved to the client that speaks to it. */
export type PlatformClientFactory = (ref: RepoRef) => PlatformClient;

/** The outcome of waiting for a platform's CI. */
export type CIResult = 'success' | 'failure' | 'unsupported';

/**
 * What Ripplefix needs from a code-hosting platform.
 *
 * Implementations are stateless with respect to the repository they act on:
 * every call names the repository it means, so one client can serve a whole
 * scan across many consumers.
 */
export interface PlatformClient {
  readonly platform: PlatformKind;
  /** The authenticated user on this platform. */
  getAuthenticatedUser(): Promise<string>;
  /**
   * Whether the authenticated user may push to the repository directly.
   * Returns false only when the platform answered that direct push is not
   * allowed (a definitive 403/404); a failure to ask - network error, timeout,
   * rate limit, 5xx - is retried and then throws instead of masquerading as
   * "no access".
   */
  canPushDirectly(ref: RepoRef): Promise<boolean>;
  /** A fork of the repository to push to, created when it does not exist yet. */
  ensureFork(ref: RepoRef): Promise<string>;
  /** The URL used to push a branch, carrying the platform's credentials. */
  authenticatedRemoteUrl(ref: RepoRef, owner: string): string;
  /** Open a pull request (a merge request on GitLab). */
  openPullRequest(input: OpenPullRequestInput): Promise<OpenedPullRequest>;
  /** The open pull requests of a repository, optionally of one branch. */
  listOpenPullRequests(ref: RepoRef, branch?: string): Promise<PullRequestInfo[]>;
  /** One pull request, with its live state. */
  getPullRequest(ref: RepoRef, number: number): Promise<PullRequestInfo>;
  /** Close or reopen a pull request. */
  setPullRequestState(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void>;
  /** Add labels to a pull request. */
  addLabels(ref: RepoRef, number: number, labels: string[]): Promise<void>;
  /** Ask for reviews. */
  requestReviewers(ref: RepoRef, number: number, reviewers: string[]): Promise<void>;
  /** Create a branch at an existing commit. */
  createBranch(ref: RepoRef, branch: string, sha: string): Promise<void>;
  /** Delete a branch. */
  deleteBranch(ref: RepoRef, branch: string): Promise<void>;
  /** Wait for the platform's CI to finish on the change. */
  waitForCI(ref: RepoRef, number: number): Promise<CIResult>;
  /**
   * Optional Issue lifecycle. GitHub implements these today; a platform
   * without them simply keeps the migration lifecycle in Ripplefix's database.
   */
  createIssue?(input: CreateIssueInput): Promise<IssueInfo>;
  commentOnIssue?(ref: RepoRef, number: number, body: string): Promise<void>;
  setIssueState?(ref: RepoRef, number: number, state: 'open' | 'closed'): Promise<void>;
  /**
   * Organization-scoped repository discovery (GitHub today). Platforms without
   * it leave the method out and organization discovery says so explicitly.
   */
  listOrganizationRepositories?(org: string): Promise<OrganizationRepository[]>;
}

/** The read-only platform surface ripplefix discover --org needs. */
export interface OrganizationDiscoveryClient {
  listOrganizationRepositories(org: string): Promise<OrganizationRepository[]>;
  authenticatedRemoteUrl(ref: RepoRef, owner: string): string;
}
