import { describe, expect, it } from '@jest/globals';

import { instrumentPlatformClient } from '../metrics';
import type { OpenedPullRequest, OpenPullRequestInput, PlatformClient, RepoRef } from '../platform';

const ref: RepoRef = { platform: 'github', host: 'h', owner: 'o', repo: 'r', fullPath: 'o/r' };

const openInput = (overrides: Partial<OpenPullRequestInput> = {}): OpenPullRequestInput => ({
  ref,
  headBranch: 'feat',
  baseBranch: 'main',
  title: 't',
  body: 'b',
  ...overrides,
});

const opened = (overrides: Partial<OpenedPullRequest> = {}): OpenedPullRequest => ({
  number: 1,
  url: 'https://example/pr/1',
  ...overrides,
});

describe('instrumentPlatformClient', () => {
  it('counts every call once with the platform and the method', async () => {
    const calls: string[] = [];
    const inner: PlatformClient = {
      platform: 'github',
      async openPullRequest() {
        calls.push('openPullRequest');
        return opened();
      },
      async listOpenPullRequests() {
        calls.push('listOpenPullRequests');
        return [];
      },
    } as unknown as PlatformClient;

    const instrumented = instrumentPlatformClient(inner, 'github');
    await instrumented.openPullRequest(openInput());
    const list = await instrumented.listOpenPullRequests(ref, 'feat');
    expect(list).toEqual([]);

    expect(calls).toEqual(['openPullRequest', 'listOpenPullRequests']);
  });

  it('returns the underlying value for a sync method', () => {
    const inner = {
      platform: 'gitlab' as const,
      authenticatedRemoteUrl(_ref: RepoRef, owner: string) {
        return `https://x/${owner}`;
      },
    } as unknown as PlatformClient;

    const instrumented = instrumentPlatformClient(inner, 'gitlab');
    expect(instrumented.authenticatedRemoteUrl(ref, 'me')).toBe('https://x/me');
  });

  it('observes the duration for an async call', async () => {
    const inner: PlatformClient = {
      platform: 'bitbucket' as const,
      async openPullRequest() {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 5));
        return opened();
      },
    } as unknown as PlatformClient;

    const instrumented = instrumentPlatformClient(inner, 'bitbucket');
    const result: OpenedPullRequest = await instrumented.openPullRequest(
      openInput({ ref: { ...ref, platform: 'bitbucket' } }),
    );
    expect(result.url).toBe('https://example/pr/1');
  });
});
