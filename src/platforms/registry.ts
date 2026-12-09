import { detectPlatform, type PlatformHints } from './detect';
import { GitHubClient } from './github-client';
import { GitLabClient } from './gitlab-client';
import type { PlatformClient, PlatformKind, RepoRef } from './platform';

/** The credentials a platform run may use. */
export interface PlatformCredentialSources {
  github_token?: string;
  gitlab_token?: string;
  bitbucket_token?: string;
  /** Tokens per platform, for setups that prefer one map over single keys. */
  platform_tokens?: Record<string, string>;
  /** The base URL of a GitHub Enterprise install. */
  github_base_url?: string;
  /** The base URL of a self-hosted GitLab install. */
  gitlab_base_url?: string;
}

const ENV_VARS: Record<PlatformKind, string> = {
  github: 'GITHUB_TOKEN',
  gitlab: 'GITLAB_TOKEN',
  bitbucket: 'BITBUCKET_TOKEN',
};

/** The token to use for a platform: the config first, then the environment. */
export function resolveToken(platform: PlatformKind, security: PlatformCredentialSources): string {
  const direct =
    platform === 'github'
      ? security.github_token
      : platform === 'gitlab'
        ? security.gitlab_token
        : security.bitbucket_token;
  const token = direct ?? security.platform_tokens?.[platform] ?? process.env[ENV_VARS[platform]];
  return token ?? '';
}

/** Whether any platform credential is configured. */
export function hasAnyToken(security: PlatformCredentialSources): boolean {
  if (resolveToken('github', security) !== '') {
    return true;
  }
  if (resolveToken('gitlab', security) !== '') {
    return true;
  }
  return resolveToken('bitbucket', security) !== '';
}

/** How the platform of a repository URL is decided, from the credentials. */
export function platformHints(security: PlatformCredentialSources): PlatformHints {
  return {
    githubBaseUrl: security.github_base_url,
    gitlabBaseUrl: security.gitlab_base_url,
  };
}

/** The repository a consumer points at, resolved to a platform. */
export function resolveRepo(
  repoUrl: string,
  security: PlatformCredentialSources,
  platform?: PlatformKind,
): RepoRef | undefined {
  return detectPlatform(repoUrl, { ...platformHints(security), platform });
}

/** The client that speaks to a repository's platform. */
export function createPlatformClient(
  ref: RepoRef,
  security: PlatformCredentialSources,
): PlatformClient {
  const token = resolveToken(ref.platform, security);
  if (token === '') {
    throw new Error(`No ${ref.platform} token configured for ${ref.fullPath}`);
  }

  switch (ref.platform) {
    case 'github':
      return new GitHubClient({ token, baseUrl: security.github_base_url });
    case 'gitlab':
      return new GitLabClient({ token, baseUrl: security.gitlab_base_url });
    default:
      throw new Error(`Unsupported platform: ${ref.platform}`);
  }
}
