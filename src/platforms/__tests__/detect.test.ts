import { describe, expect, it } from '@jest/globals';

import { detectPlatform, parseRepositoryUrl } from '../detect';

describe('parseRepositoryUrl', () => {
  it('parses https URLs', () => {
    expect(parseRepositoryUrl('https://github.com/acme/web.git')).toEqual({
      host: 'github.com',
      path: 'acme/web',
    });
  });

  it('parses ssh URLs', () => {
    expect(parseRepositoryUrl('git@gitlab.com:group/sub/project.git')).toEqual({
      host: 'gitlab.com',
      path: 'group/sub/project',
    });
  });

  it('parses a plain owner/repo', () => {
    expect(parseRepositoryUrl('acme/web')).toEqual({ host: 'github.com', path: 'acme/web' });
  });

  it('rejects what is not a repository URL', () => {
    expect(parseRepositoryUrl('')).toBeUndefined();
    expect(parseRepositoryUrl('not-a-repo')).toBeUndefined();
  });

  it('parses a path with a single segment', () => {
    expect(parseRepositoryUrl('https://github.com/acme')).toEqual({
      host: 'github.com',
      path: 'acme',
    });
  });
});

describe('detectPlatform', () => {
  it('resolves a GitHub repository', () => {
    expect(detectPlatform('https://github.com/acme/web.git')).toEqual({
      platform: 'github',
      host: 'github.com',
      owner: 'acme',
      repo: 'web',
      fullPath: 'acme/web',
    });
  });

  it('resolves a GitLab repository, subgroups included', () => {
    expect(detectPlatform('https://gitlab.com/group/sub/project.git')).toEqual({
      platform: 'gitlab',
      host: 'gitlab.com',
      owner: 'group/sub',
      repo: 'project',
      fullPath: 'group/sub/project',
    });
  });

  it('resolves a GitHub Enterprise install from its base URL', () => {
    const ref = detectPlatform('https://github.acme.com/acme/web.git', {
      githubBaseUrl: 'https://github.acme.com',
    });

    expect(ref?.platform).toBe('github');
    expect(ref?.host).toBe('github.acme.com');
  });

  it('resolves a self-hosted GitLab from its base URL', () => {
    const ref = detectPlatform('https://gitlab.acme.com/group/web.git', {
      gitlabBaseUrl: 'https://gitlab.acme.com',
    });

    expect(ref?.platform).toBe('gitlab');
    expect(ref?.host).toBe('gitlab.acme.com');
  });

  it('honours an explicit platform', () => {
    const ref = detectPlatform('https://code.acme.com/group/web.git', { platform: 'gitlab' });

    expect(ref?.platform).toBe('gitlab');
  });

  it('does not guess a platform it does not know', () => {
    expect(detectPlatform('https://code.acme.com/group/web.git')).toBeUndefined();
  });

  it('needs a namespace and a repository name', () => {
    expect(detectPlatform('https://github.com/acme')).toBeUndefined();
  });

  it('resolves an Azure DevOps repository', () => {
    expect(detectPlatform('https://dev.azure.com/acme/Payments/_git/web')).toEqual({
      platform: 'azuredevops',
      host: 'dev.azure.com',
      owner: 'Payments',
      repo: 'web',
      fullPath: 'acme/Payments/_git/web',
      organization: 'acme',
    });
  });

  it('resolves the Azure DevOps SSH form', () => {
    const ref = detectPlatform('git@ssh.dev.azure.com:v3/acme/Payments/web');

    expect(ref?.platform).toBe('azuredevops');
    expect(ref?.host).toBe('dev.azure.com');
    expect(ref?.owner).toBe('Payments');
    expect(ref?.repo).toBe('web');
    expect(ref?.organization).toBe('acme');
  });

  it('resolves an Azure DevOps Server install from its base URL', () => {
    const ref = detectPlatform('https://tfs.acme.com/DefaultCollection/Payments/_git/web', {
      azureBaseUrl: 'https://tfs.acme.com/DefaultCollection',
    });

    expect(ref?.platform).toBe('azuredevops');
    expect(ref?.owner).toBe('Payments');
    expect(ref?.organization).toBe('DefaultCollection');
    expect(ref?.fullPath).toBe('DefaultCollection/Payments/_git/web');
  });

  it('resolves the legacy Azure DevOps host', () => {
    const ref = detectPlatform('https://acme.visualstudio.com/Payments/_git/web');

    expect(ref?.platform).toBe('azuredevops');
    expect(ref?.host).toBe('acme.visualstudio.com');
    expect(ref?.owner).toBe('Payments');
    expect(ref?.organization).toBeUndefined();
  });
});
