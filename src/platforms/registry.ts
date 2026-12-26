import { AzureDevOpsClient } from './azure-devops-client';
import { BitbucketClient } from './bitbucket-client';
import { detectPlatform, type PlatformHints } from './detect';
import { GitHubClient } from './github-client';
import { GitLabClient } from './gitlab-client';
import { instrumentPlatformClient } from './metrics';
import type {
  OrganizationDiscoveryClient,
  PlatformClient,
  PlatformKind,
  RepoRef,
} from './platform';

/** The credentials a platform run may use. */
export interface PlatformCredentialSources {
  github_token?: string;
  gitlab_token?: string;
  bitbucket_token?: string;
  /** An Azure DevOps personal access token. */
  azure_devops_token?: string;
  /** The Bitbucket username the token belongs to - app passwords need one. */
  bitbucket_username?: string;
  /** Tokens per platform, for setups that prefer one map over single keys. */
  platform_tokens?: Record<string, string>;
  /** The base URL of a GitHub Enterprise install. */
  github_base_url?: string;
  /** The base URL of a self-hosted GitLab install. */
  gitlab_base_url?: string;
  /** The base URL of an Azure DevOps Server install. */
  azure_devops_base_url?: string;
}

const ENV_VARS: Record<PlatformKind, string> = {
  github: 'GITHUB_TOKEN',
  gitlab: 'GITLAB_TOKEN',
  bitbucket: 'BITBUCKET_TOKEN',
  azuredevops: 'AZURE_DEVOPS_TOKEN',
};

/** The token to use for a platform: the config first, then the environment. */
export function resolveToken(platform: PlatformKind, security: PlatformCredentialSources): string {
  const direct =
    platform === 'github'
      ? security.github_token
      : platform === 'gitlab'
        ? security.gitlab_token
        : platform === 'bitbucket'
          ? security.bitbucket_token
          : security.azure_devops_token;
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
  if (resolveToken('bitbucket', security) !== '') {
    return true;
  }
  return resolveToken('azuredevops', security) !== '';
}

/** How the platform of a repository URL is decided, from the credentials. */
export function platformHints(security: PlatformCredentialSources): PlatformHints {
  return {
    githubBaseUrl: security.github_base_url,
    gitlabBaseUrl: security.gitlab_base_url,
    azureBaseUrl: security.azure_devops_base_url,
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

/** The Bitbucket username, from the config or the environment. */
export function resolveBitbucketUsername(security: PlatformCredentialSources): string {
  return security.bitbucket_username ?? process.env.BITBUCKET_USERNAME ?? '';
}

/** The client that speaks to a repository's platform. */
export function createPlatformClient(
  ref: RepoRef,
  security: PlatformCredentialSources,
): PlatformClient {
  return instrumentPlatformClient(buildPlatformClient(ref, security), ref.platform);
}

/** The client that speaks to a repository's platform, before instrumentation. */
function buildPlatformClient(ref: RepoRef, security: PlatformCredentialSources): PlatformClient {
  const platform: string = ref.platform;
  const token = resolveToken(ref.platform, security);
  if (token === '') {
    throw new Error(`No ${platform} token configured for ${ref.fullPath}`);
  }

  switch (ref.platform) {
    case 'github':
      return new GitHubClient({ token, baseUrl: security.github_base_url });
    case 'gitlab':
      return new GitLabClient({ token, baseUrl: security.gitlab_base_url });
    case 'bitbucket': {
      const username = resolveBitbucketUsername(security);
      if (username === '') {
        throw new Error(
          'Bitbucket needs a username: set security.bitbucket_username or BITBUCKET_USERNAME.',
        );
      }
      return new BitbucketClient({ token, username });
    }
    case 'azuredevops':
      return new AzureDevOpsClient({
        token,
        host: ref.host,
        organization: ref.organization,
        project: ref.owner,
      });
    default:
      throw new Error(`Unsupported platform: ${platform}`);
  }
}

/** The read-only client for ripplefix discover --org on one platform. */
export function createOrganizationDiscoveryClient(
  platform: PlatformKind,
  security: PlatformCredentialSources,
): OrganizationDiscoveryClient {
  if (platform !== 'github') {
    throw new Error(
      'Organization discovery is not available for ' +
        platform +
        ' yet; --platform github is supported today.',
    );
  }
  const token = resolveToken('github', security);
  if (token === '') {
    throw new Error(
      'No GitHub token configured for organization discovery. Set GITHUB_TOKEN or security.github_token in ripplefix.yaml.',
    );
  }
  return new GitHubClient({ token, baseUrl: security.github_base_url });
}
