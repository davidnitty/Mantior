import type { PlatformKind, RepoRef } from './platform';

/** How the platform of a repository URL is decided. */
export interface PlatformHints {
  /** An explicit platform, e.g. from the consumer config. */
  platform?: PlatformKind;
  /** The base URL of a GitHub Enterprise installation. */
  githubBaseUrl?: string;
  /** The base URL of a self-hosted GitLab installation. */
  gitlabBaseUrl?: string;
}

const PUBLIC_HOSTS: Record<string, PlatformKind> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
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
  return PUBLIC_HOSTS[host];
}

/**
 * Resolve a consumer's repository URL into the platform and repository it
 * means. Returns undefined when the host is not a platform Mantior knows.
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

  const segments = parsed.path.split('/').filter(segment => segment.length > 0);
  if (segments.length < 2) {
    return undefined;
  }

  const repo = segments[segments.length - 1] ?? '';
  const owner = segments.slice(0, -1).join('/');
  return { platform, host: parsed.host, owner, repo, fullPath: parsed.path };
}
