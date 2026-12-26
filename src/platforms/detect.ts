import type { PlatformKind, RepoRef } from './platform';

/** How the platform of a repository URL is decided. */
export interface PlatformHints {
  /** An explicit platform, e.g. from the consumer config. */
  platform?: PlatformKind;
  /** The base URL of a GitHub Enterprise installation. */
  githubBaseUrl?: string;
  /** The base URL of a self-hosted GitLab installation. */
  gitlabBaseUrl?: string;
  /** The base URL of an Azure DevOps Server installation. */
  azureBaseUrl?: string;
}

const PUBLIC_HOSTS: Record<string, PlatformKind> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
  'dev.azure.com': 'azuredevops',
};

/** The SSH hosts Azure DevOps clones from. */
const AZURE_SSH_HOSTS: Record<string, string> = {
  'ssh.dev.azure.com': 'dev.azure.com',
};

interface ParsedRepository {
  host: string;
  path: string;
}

/** The host of a base URL, lower-cased. */
function hostOf(baseUrl?: string): string | undefined {
  if (!baseUrl) {
    return undefined;
  }
  try {
    return new URL(baseUrl).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Strip a trailing '.git' from a repository path. */
function stripGit(path: string): string | undefined {
  const cleaned = path.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * The host and path of a repository URL.
 * Handles the HTTPS, SSH and plain 'owner/repo' forms.
 */
export function parseRepositoryUrl(repoUrl: string): ParsedRepository | undefined {
  const url = repoUrl.trim();
  if (url.length === 0) {
    return undefined;
  }

  const ssh = /^git@([^:]+):(.+)$/.exec(url);
  if (ssh) {
    const path = stripGit(ssh[2] ?? '');
    return path ? { host: (ssh[1] ?? '').toLowerCase(), path } : undefined;
  }

  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      const path = stripGit(parsed.pathname);
      return path ? { host: parsed.host.toLowerCase(), path } : undefined;
    } catch {
      return undefined;
    }
  }

  if (/^[^/\s]+\/[^/\s]+$/.test(url)) {
    const path = stripGit(url);
    return path ? { host: 'github.com', path } : undefined;
  }

  return undefined;
}

/** The platform a host belongs to, given the configured self-hosted installs. */
function platformForHost(host: string, hints: PlatformHints): PlatformKind | undefined {
  const githubHost = hostOf(hints.githubBaseUrl);
  if (githubHost !== undefined && githubHost === host) {
    return 'github';
  }
  const gitlabHost = hostOf(hints.gitlabBaseUrl);
  if (gitlabHost !== undefined && gitlabHost === host) {
    return 'gitlab';
  }
  const azureHost = hostOf(hints.azureBaseUrl);
  if (azureHost !== undefined && azureHost === host) {
    return 'azuredevops';
  }
  if (host.endsWith('.visualstudio.com')) {
    return 'azuredevops';
  }
  if (host in AZURE_SSH_HOSTS || host === 'vs-ssh.visualstudio.com') {
    return 'azuredevops';
  }
  return PUBLIC_HOSTS[host];
}

/**
 * Resolve an Azure DevOps repository path.
 *
 * The HTTPS form is '{organization}/{project}/_git/{repository}', the SSH form
 * is 'v3/{organization}/{project}/{repository}', and the legacy form leaves the
 * organization in the host.
 */
function parseAzureRef(host: string, path: string): RepoRef | undefined {
  const segments = path.split('/').filter(segment => segment.length > 0);
  const gitIndex = segments.indexOf('_git');
  let organization: string;
  let project: string;
  let repo: string;

  if (gitIndex > 0) {
    const left = segments.slice(0, gitIndex);
    project = left[left.length - 1] ?? '';
    organization = left.slice(0, -1).join('/');
    repo = segments[gitIndex + 1] ?? '';
  } else {
    // The SSH form: v3/{organization}/{project}/{repository}
    const withoutVersion = segments[0] === 'v3' ? segments.slice(1) : segments;
    if (withoutVersion.length < 3) {
      return undefined;
    }
    repo = withoutVersion[withoutVersion.length - 1] ?? '';
    project = withoutVersion[withoutVersion.length - 2] ?? '';
    organization = withoutVersion.slice(0, -2).join('/');
  }

  if (!repo || !project) {
    return undefined;
  }

  // The SSH host is not the API host.
  let apiHost = host;
  if (AZURE_SSH_HOSTS[host] !== undefined) {
    apiHost = AZURE_SSH_HOSTS[host] ?? host;
  } else if (host === 'vs-ssh.visualstudio.com') {
    apiHost = `${organization}.visualstudio.com`;
    organization = '';
  }

  const fullPath = [organization, project, '_git', repo].filter(Boolean).join('/');
  return {
    platform: 'azuredevops',
    host: apiHost,
    owner: project,
    repo,
    fullPath,
    organization: organization === '' ? undefined : organization,
  };
}

/**
 * Resolve a consumer's repository URL into the platform and repository it
 * means. Returns undefined when the host is not a platform Ripplefix knows.
 */
export function detectPlatform(repoUrl: string, hints: PlatformHints = {}): RepoRef | undefined {
  const parsed = parseRepositoryUrl(repoUrl);
  if (!parsed) {
    return undefined;
  }

  const platform = hints.platform ?? platformForHost(parsed.host, hints);
  if (!platform) {
    return undefined;
  }

  if (platform === 'azuredevops') {
    return parseAzureRef(parsed.host, parsed.path);
  }

  const segments = parsed.path.split('/').filter(segment => segment.length > 0);
  if (segments.length < 2) {
    return undefined;
  }

  const repo = segments[segments.length - 1] ?? '';
  const owner = segments.slice(0, -1).join('/');
  return { platform, host: parsed.host, owner, repo, fullPath: parsed.path };
}
