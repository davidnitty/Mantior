import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import type { RipplefixConfig } from '../../config/loader';
import type { BreakingChange } from '../../diff/engine';
import { detectPlatform } from '../../platforms/detect';
import { PROpener, PROpeningStrategy } from '../pr-opener';

// Mocked GitHub/simple-git so the full PR-opening flow runs without a token.
const mockGit = {
  checkoutLocalBranch: jest.fn(),
  add: jest.fn(),
  commit: jest.fn(),
  push: jest.fn(),
  addRemote: jest.fn(),
};

const mockOctokitApi = {
  users: { getAuthenticated: jest.fn() },
  repos: {
    getCollaboratorPermissionLevel: jest.fn(),
    createFork: jest.fn(),
    listForks: jest.fn(),
  },
  pulls: { create: jest.fn(), requestReviewers: jest.fn() },
  issues: { addLabels: jest.fn() },
};

jest.mock('@octokit/rest', () => ({
  Octokit: jest.fn(() => mockOctokitApi),
}));

jest.mock('simple-git', () => ({
  __esModule: true,
  default: jest.fn(() => mockGit),
}));

describe('PROpener (mocked GitHub)', () => {
  let testDir: string;

  const config: RipplefixConfig = {
    api: { name: 'Test API', spec: 'spec.yaml', reference_url: 'http://example.com' },
    consumers: [],
    security: { github_token: 'test-token' },
    rules: { auto_pr: true, pr_labels: [] },
    mappings: [],
    notifications: {},
  };

  const change: BreakingChange = {
    type: 'property_removed',
    severity: 'breaking',
    confidence: 100,
    message: 'amount removed',
  };

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-mock-'));
    mockGit.checkoutLocalBranch.mockResolvedValue(undefined);
    mockGit.add.mockResolvedValue(undefined);
    mockGit.commit.mockResolvedValue(undefined);
    mockGit.push.mockResolvedValue(undefined);
    mockGit.addRemote.mockResolvedValue(undefined);
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('parses https, ssh and plain repo URLs', () => {
    expect(detectPlatform('https://github.com/acme/web.git')).toMatchObject({
      owner: 'acme',
      repo: 'web',
      platform: 'github',
    });
    expect(detectPlatform('git@github.com:acme/web.git')).toMatchObject({ owner: 'acme' });
    expect(detectPlatform('acme/web')).toMatchObject({ owner: 'acme', repo: 'web' });
    expect(detectPlatform('not-a-repo')).toBeUndefined();
  });

  it('opens a PR directly when the user has write access', async () => {
    mockOctokitApi.users.getAuthenticated.mockResolvedValue({ data: { login: 'ripplefix-bot' } });
    mockOctokitApi.repos.getCollaboratorPermissionLevel.mockResolvedValue({
      data: { permission: 'write' },
    });
    mockOctokitApi.pulls.create.mockResolvedValue({
      data: { html_url: 'https://github.com/acme/web/pull/7', number: 7 },
    });
    mockOctokitApi.issues.addLabels.mockResolvedValue({});
    mockOctokitApi.pulls.requestReviewers.mockResolvedValue({});

    const opener = new PROpener(config);
    const result = await opener.createPR(
      testDir,
      'https://github.com/acme/web.git',
      'main',
      { 'README.md': '# fixed' },
      [change],
      { labels: ['automated'], reviewers: ['alice'] },
    );

    expect(result.strategy).toBe(PROpeningStrategy.DIRECT);
    expect(result.prNumber).toBe(7);
    expect(result.prUrl).toBe('https://github.com/acme/web/pull/7');
    expect(mockOctokitApi.issues.addLabels).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      issue_number: 7,
      labels: ['automated'],
    });
    expect(mockOctokitApi.pulls.requestReviewers).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'web',
      pull_number: 7,
      reviewers: ['alice'],
    });
  });

  it('uses the fork strategy when preferred', async () => {
    mockOctokitApi.users.getAuthenticated.mockResolvedValue({ data: { login: 'ripplefix-bot' } });
    mockOctokitApi.repos.listForks.mockResolvedValue({
      data: [{ owner: { login: 'ripplefix-bot' } }],
    });
    mockOctokitApi.pulls.create.mockResolvedValue({
      data: { html_url: 'https://github.com/acme/web/pull/8', number: 8 },
    });

    const opener = new PROpener(config);
    const result = await opener.createPR(
      testDir,
      'https://github.com/acme/web.git',
      'main',
      { 'README.md': '# fixed' },
      [change],
      { strategy: PROpeningStrategy.FORK },
    );

    expect(result.strategy).toBe(PROpeningStrategy.FORK);
    expect(mockGit.addRemote).toHaveBeenCalledTimes(1);
  });

  it('does not fall back to a fork when push access cannot be verified', async () => {
    mockOctokitApi.users.getAuthenticated.mockResolvedValue({ data: { login: 'ripplefix-bot' } });
    mockOctokitApi.repos.getCollaboratorPermissionLevel.mockRejectedValue(
      Object.assign(new Error('fetch failed'), { status: 500 }),
    );
    mockOctokitApi.repos.createFork.mockClear();

    const opener = new PROpener(config);
    await expect(
      opener.createPR(testDir, 'https://github.com/acme/web.git', 'main', {}, [change]),
    ).rejects.toThrow('Could not verify push access to acme/web on GitHub: fetch failed');
    expect(mockOctokitApi.repos.createFork).not.toHaveBeenCalled();
    expect(mockGit.push).not.toHaveBeenCalled();
  });

  it('propagates PR creation failures', async () => {
    mockOctokitApi.users.getAuthenticated.mockResolvedValue({ data: { login: 'ripplefix-bot' } });
    mockOctokitApi.repos.getCollaboratorPermissionLevel.mockResolvedValue({
      data: { permission: 'write' },
    });
    mockOctokitApi.pulls.create.mockRejectedValue(new Error('API Error'));

    const opener = new PROpener(config);
    await expect(
      opener.createPR(testDir, 'https://github.com/acme/web.git', 'main', {}, [change]),
    ).rejects.toThrow('API Error');
  });

  it('rejects invalid repo URLs', async () => {
    const opener = new PROpener(config);
    await expect(
      opener.createPR(testDir, 'https://not-github.com/x', 'main', {}, [change]),
    ).rejects.toThrow('Unsupported repository URL');
  });
});
