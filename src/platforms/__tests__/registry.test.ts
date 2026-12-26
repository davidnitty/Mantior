import { describe, expect, it } from '@jest/globals';

import { AzureDevOpsClient } from '../azure-devops-client';
import { BitbucketClient } from '../bitbucket-client';
import { GitHubClient } from '../github-client';
import { GitLabClient } from '../gitlab-client';
import type { RepoRef } from '../platform';
import {
  createOrganizationDiscoveryClient,
  createPlatformClient,
  hasAnyToken,
  resolveRepo,
  resolveToken,
} from '../registry';

const githubRef: RepoRef = {
  platform: 'github',
  host: 'github.com',
  owner: 'acme',
  repo: 'web',
  fullPath: 'acme/web',
};

const gitlabRef: RepoRef = {
  platform: 'gitlab',
  host: 'gitlab.com',
  owner: 'group',
  repo: 'web',
  fullPath: 'group/web',
};

const azureRef: RepoRef = {
  platform: 'azuredevops',
  host: 'dev.azure.com',
  owner: 'Payments',
  repo: 'web',
  fullPath: 'acme/Payments/_git/web',
  organization: 'acme',
};

describe('resolveToken', () => {
  it('prefers the configured token over the environment', () => {
    expect(resolveToken('github', { github_token: 'from-config' })).toBe('from-config');
  });

  it('falls back to the environment', () => {
    expect(resolveToken('github', {})).toBe(process.env.GITHUB_TOKEN ?? '');
    expect(resolveToken('gitlab', {})).toBe(process.env.GITLAB_TOKEN ?? '');
  });

  it('reads the per-platform token map', () => {
    expect(resolveToken('gitlab', { platform_tokens: { gitlab: 'map-token' } })).toBe('map-token');
  });

  it('reads the Azure DevOps token', () => {
    expect(resolveToken('azuredevops', { azure_devops_token: 'ado-token' })).toBe('ado-token');
    expect(resolveToken('azuredevops', {})).toBe(process.env.AZURE_DEVOPS_TOKEN ?? '');
  });
});

describe('hasAnyToken', () => {
  it('is true when a platform token is configured', () => {
    expect(hasAnyToken({ gitlab_token: 'token' })).toBe(true);
  });

  it('is false without any token', () => {
    const github = process.env.GITHUB_TOKEN;
    const gitlab = process.env.GITLAB_TOKEN;
    const bitbucket = process.env.BITBUCKET_TOKEN;
    const azure = process.env.AZURE_DEVOPS_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITLAB_TOKEN;
    delete process.env.BITBUCKET_TOKEN;
    delete process.env.AZURE_DEVOPS_TOKEN;

    try {
      expect(hasAnyToken({})).toBe(false);
    } finally {
      process.env.GITHUB_TOKEN = github;
      process.env.GITLAB_TOKEN = gitlab;
      process.env.BITBUCKET_TOKEN = bitbucket;
      process.env.AZURE_DEVOPS_TOKEN = azure;
    }
  });

  it('is true when only an Azure DevOps token is configured', () => {
    const github = process.env.GITHUB_TOKEN;
    const gitlab = process.env.GITLAB_TOKEN;
    const bitbucket = process.env.BITBUCKET_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITLAB_TOKEN;
    delete process.env.BITBUCKET_TOKEN;

    try {
      expect(hasAnyToken({ azure_devops_token: 'ado-token' })).toBe(true);
    } finally {
      process.env.GITHUB_TOKEN = github;
      process.env.GITLAB_TOKEN = gitlab;
      process.env.BITBUCKET_TOKEN = bitbucket;
    }
  });
});

describe('resolveRepo', () => {
  it('resolves a repository to its platform', () => {
    expect(resolveRepo('https://gitlab.com/group/web.git', {})?.platform).toBe('gitlab');
  });
});

describe('createPlatformClient', () => {
  it('creates a GitHub client', () => {
    const client = createPlatformClient(githubRef, { github_token: 'token' });

    expect(client).toBeInstanceOf(GitHubClient);
    expect(client.platform).toBe('github');
  });

  it('creates a GitLab client', () => {
    const client = createPlatformClient(gitlabRef, { gitlab_token: 'token' });

    expect(client).toBeInstanceOf(GitLabClient);
    expect(client.platform).toBe('gitlab');
  });

  it('fails when the platform has no token', () => {
    const gitlab = process.env.GITLAB_TOKEN;
    delete process.env.GITLAB_TOKEN;

    try {
      expect(() => createPlatformClient(gitlabRef, {})).toThrow('No gitlab token configured');
    } finally {
      process.env.GITLAB_TOKEN = gitlab;
    }
  });

  it('creates a Bitbucket client', () => {
    const bitbucket: RepoRef = { ...githubRef, platform: 'bitbucket' };
    const client = createPlatformClient(bitbucket, {
      bitbucket_token: 'token',
      bitbucket_username: 'ripplefix-bot',
    });

    expect(client).toBeInstanceOf(BitbucketClient);
    expect(client.platform).toBe('bitbucket');
  });

  it('fails when Bitbucket has no username', () => {
    const bitbucket: RepoRef = { ...githubRef, platform: 'bitbucket' };

    expect(() => createPlatformClient(bitbucket, { bitbucket_token: 'token' })).toThrow(
      'Bitbucket needs a username',
    );
  });

  it('creates an Azure DevOps client', () => {
    const client = createPlatformClient(azureRef, { azure_devops_token: 'token' });

    expect(client).toBeInstanceOf(AzureDevOpsClient);
    expect(client.platform).toBe('azuredevops');
  });
});

describe('createOrganizationDiscoveryClient', () => {
  it('creates a GitHub discovery client from the configured token', () => {
    const client = createOrganizationDiscoveryClient('github', { github_token: 'token' });

    expect(typeof client.listOrganizationRepositories).toBe('function');
    expect(client.authenticatedRemoteUrl(githubRef, 'acme')).toBe(
      'https://x-access-token:token@github.com/acme/web.git',
    );
  });

  it('fails without a GitHub token', () => {
    const github = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(() => createOrganizationDiscoveryClient('github', {})).toThrow(
        /No GitHub token configured for organization discovery/,
      );
    } finally {
      process.env.GITHUB_TOKEN = github;
    }
  });

  it('rejects platforms that do not support organization discovery yet', () => {
    expect(() => createOrganizationDiscoveryClient('gitlab', { gitlab_token: 'token' })).toThrow(
      /Organization discovery is not available for gitlab yet/,
    );
  });
});
