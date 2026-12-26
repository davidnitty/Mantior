import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { BreakingChange } from '../../diff/engine';
import type {
  OrganizationDiscoveryClient,
  OrganizationRepository,
  RepoRef,
} from '../../platforms/platform';
import type { CallSite } from '../../scanner/ast-walker';
import {
  SEARCHABLE_CHANGE_TYPES,
  buildDiscoveryLimits,
  discoverOrganization,
  isSearchableChange,
  type DiscoveryCloner,
  type DiscoveryWalker,
} from '../organization-discovery';

const removedEmail: BreakingChange = {
  type: 'property_removed',
  severity: 'breaking',
  path: '/users',
  property: 'email',
  message: 'Property "email" was removed.',
  confidence: 100,
};

const renamedName: BreakingChange = {
  type: 'property_renamed',
  severity: 'breaking',
  path: '/users',
  property: 'name',
  newProperty: 'full_name',
  message: 'Property "name" was renamed.',
  confidence: 100,
};

const endpointRemoved: BreakingChange = {
  type: 'endpoint_removed',
  severity: 'breaking',
  path: '/old',
  oldValue: '/old',
  message: 'Endpoint "/old" was removed.',
  confidence: 100,
};

const schemaRenamed: BreakingChange = {
  type: 'schema_renamed',
  severity: 'breaking',
  path: '/users',
  schema: 'User',
  oldValue: 'User',
  message: 'Schema "User" was renamed.',
  confidence: 100,
};

function repo(
  overrides: Partial<OrganizationRepository> & { name: string },
): OrganizationRepository {
  return {
    owner: 'acme',
    fullName: 'acme/' + overrides.name,
    htmlUrl: 'https://github.com/acme/' + overrides.name,
    cloneUrl: 'https://github.com/acme/' + overrides.name + '.git',
    defaultBranch: 'main',
    language: 'TypeScript',
    private: false,
    archived: false,
    fork: false,
    disabled: false,
    size: 42,
    ...overrides,
  };
}

function makeSite(
  repoPath: string,
  filePath: string,
  line: number,
  change: BreakingChange,
  column = 1,
): CallSite {
  return {
    file: join(repoPath, filePath),
    line,
    column,
    node: null,
    change,
    matchText: change.property ?? 'match',
    context: { surroundingCode: '', objectChain: [] },
  };
}

const listOrganizationRepositories = jest.fn<(org: string) => Promise<OrganizationRepository[]>>();
const authenticatedRemoteUrl = jest.fn<(ref: RepoRef, owner: string) => string>();
const clone = jest.fn<(url: string, branch?: string) => Promise<string>>();
const cleanup = jest.fn<(dir: string) => Promise<void>>();
const findCallSites =
  jest.fn<(repoPath: string, changes: BreakingChange[], language: string) => Promise<CallSite[]>>();
const scannerAvailable = jest.fn<(language: string) => Promise<boolean>>();

describe('discoverOrganization', () => {
  let dirs: string[];
  let repoByDir: Map<string, string>;
  let manifestByRepo: Record<string, string[]>;
  let client: OrganizationDiscoveryClient;
  let cloner: DiscoveryCloner;
  let walker: DiscoveryWalker;

  beforeEach(() => {
    dirs = [];
    repoByDir = new Map();
    manifestByRepo = {
      web: ['package.json', 'tsconfig.json'],
      admin: ['requirements.txt'],
      svc: ['go.mod'],
      pkg: ['package.json'],
      empty: [],
    };
    listOrganizationRepositories.mockResolvedValue([]);
    authenticatedRemoteUrl.mockImplementation(
      (ref: RepoRef, _owner: string) =>
        'https://x-access-token:secret-token@github.com/' + ref.fullPath + '.git',
    );
    clone.mockImplementation(async (url: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'ripplefix-discover-'));
      dirs.push(dir);
      const match = /acme\/([^/]+)\.git$/.exec(url);
      const name = match?.[1] ?? 'unknown';
      repoByDir.set(dir, name);
      for (const entry of manifestByRepo[name] ?? ['package.json']) {
        const target = join(dir, entry);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, '{}');
      }
      return dir;
    });
    cleanup.mockImplementation(async (dir: string) => {
      rmSync(dir, { recursive: true, force: true });
    });
    findCallSites.mockResolvedValue([]);
    scannerAvailable.mockResolvedValue(true);
    client = { listOrganizationRepositories, authenticatedRemoteUrl };
    cloner = { clone, cleanup };
    walker = { findCallSites, scannerAvailable };
  });

  afterEach(() => {
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips archived, forked and disabled repositories without cloning them', async () => {
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'archived', archived: true }),
      repo({ name: 'fork', fork: true }),
      repo({ name: 'disabled', disabled: true }),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail, endpointRemoved] },
      { client, cloner, walker },
    );

    expect(report.org).toBe('acme');
    expect(report.platform).toBe('github');
    expect(report.changesConsidered).toBe(2);
    expect(report.searchableChanges).toBe(1);
    expect(report.repositories.map(entry => entry.fullName)).toEqual([
      'acme/archived',
      'acme/disabled',
      'acme/fork',
      'acme/web',
    ]);
    expect(report.skipped).toEqual([
      { fullName: 'acme/archived', reason: 'archived' },
      { fullName: 'acme/disabled', reason: 'disabled' },
      { fullName: 'acme/fork', reason: 'fork' },
    ]);
    const archived = report.repositories.find(entry => entry.fullName === 'acme/archived');
    expect(archived?.status).toBe('skipped');
    expect(archived?.skipReason).toBe('archived');
    expect(clone).toHaveBeenCalledTimes(1);
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/web.git',
      'main',
    );
    expect(report.summary).toEqual({
      listed: 4,
      scanned: 1,
      withCallSites: 0,
      clean: 1,
      unverifiable: 0,
      skipped: 3,
      callSites: 0,
      astCallSites: 0,
      regexMatches: 0,
    });
    expect(report.limits).toHaveLength(5);
  });

  it('detects an empty repository from a branchless clone and skips it without scanning', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'empty', size: 0 })]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    expect(report.repositories[0]).toMatchObject({
      fullName: 'acme/empty',
      status: 'skipped',
      skipReason: 'empty',
      callSites: [],
    });
    expect(report.skipped).toEqual([{ fullName: 'acme/empty', reason: 'empty' }]);
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/empty.git',
      undefined,
    );
    expect(findCallSites).not.toHaveBeenCalled();
    expect(scannerAvailable).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toEqual({
      listed: 1,
      scanned: 0,
      withCallSites: 0,
      clean: 0,
      unverifiable: 0,
      skipped: 1,
      callSites: 0,
      astCallSites: 0,
      regexMatches: 0,
    });
  });

  it('scans a repository reported with size 0 instead of skipping it as empty', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'web', size: 0 })]);
    findCallSites.mockImplementation(async (repoPath: string) => [
      makeSite(repoPath, 'src/client.ts', 11, removedEmail),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const web = report.repositories[0];
    expect(web).toMatchObject({
      fullName: 'acme/web',
      status: 'call_sites',
      manifest: 'package.json',
      language: 'typescript',
      scanner: 'ast',
      confidence: 'high',
    });
    expect(web?.callSites).toEqual([
      {
        file: 'src/client.ts',
        line: 11,
        target: 'email',
        changeType: 'property_removed',
        message: 'Property "email" was removed.',
      },
    ]);
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/web.git',
      undefined,
    );
    expect(findCallSites).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toMatchObject({
      listed: 1,
      scanned: 1,
      withCallSites: 1,
      skipped: 0,
      callSites: 1,
      astCallSites: 1,
    });
  });

  it('scans each candidate in its manifest language and reports normalized call sites', async () => {
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web', defaultBranch: 'trunk' }),
      repo({ name: 'admin', defaultBranch: 'develop' }),
      repo({ name: 'svc' }),
    ]);
    findCallSites.mockImplementation(async (repoPath: string) => {
      const name = repoByDir.get(repoPath);
      if (name === 'web') {
        return [
          makeSite(repoPath, 'src/zeta.ts', 3, removedEmail),
          makeSite(repoPath, 'src/alpha.ts', 20, renamedName),
          makeSite(repoPath, 'src/alpha.ts', 4, removedEmail),
        ];
      }
      if (name === 'admin') {
        return [makeSite(repoPath, 'app/http.py', 7, removedEmail)];
      }
      if (name === 'svc') {
        return [makeSite(repoPath, 'client/api.go', 11, removedEmail)];
      }
      return [];
    });
    const progress: string[] = [];

    const report = await discoverOrganization(
      {
        org: 'acme',
        changes: [removedEmail, renamedName, endpointRemoved],
        configuredRepositories: ['git@github.com:Acme/Web.git'],
        onProgress: message => progress.push(message),
      },
      { client, cloner, walker },
    );

    const web = report.repositories.find(entry => entry.fullName === 'acme/web');
    expect(web).toMatchObject({
      status: 'call_sites',
      manifest: 'package.json',
      language: 'typescript',
      scanner: 'ast',
      confidence: 'high',
      configured: true,
      apiLanguage: 'TypeScript',
    });
    expect(web?.callSites).toEqual([
      {
        file: 'src/alpha.ts',
        line: 4,
        target: 'email',
        changeType: 'property_removed',
        message: 'Property "email" was removed.',
      },
      {
        file: 'src/alpha.ts',
        line: 20,
        target: 'name',
        changeType: 'property_renamed',
        message: 'Property "name" was renamed.',
      },
      {
        file: 'src/zeta.ts',
        line: 3,
        target: 'email',
        changeType: 'property_removed',
        message: 'Property "email" was removed.',
      },
    ]);
    const admin = report.repositories.find(entry => entry.fullName === 'acme/admin');
    expect(admin).toMatchObject({
      status: 'call_sites',
      manifest: 'requirements.txt',
      language: 'python',
      scanner: 'ast',
      confidence: 'high',
      configured: false,
    });
    expect(admin?.callSites[0]?.file).toBe('app/http.py');
    const svc = report.repositories.find(entry => entry.fullName === 'acme/svc');
    expect(svc).toMatchObject({
      status: 'call_sites',
      manifest: 'go.mod',
      language: 'go',
      scanner: 'regex',
      confidence: 'high',
    });
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/web.git',
      'trunk',
    );
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/admin.git',
      'develop',
    );
    expect(authenticatedRemoteUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'github',
        host: 'github.com',
        owner: 'acme',
        repo: 'web',
        fullPath: 'acme/web',
      }),
      'acme',
    );
    expect(scannerAvailable).toHaveBeenCalledWith('typescript');
    expect(scannerAvailable).toHaveBeenCalledWith('python');
    expect(scannerAvailable).toHaveBeenCalledWith('go');
    expect(findCallSites).toHaveBeenCalledWith(
      expect.any(String),
      [removedEmail, renamedName, endpointRemoved],
      'typescript',
    );
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(report.summary).toEqual({
      listed: 3,
      scanned: 3,
      withCallSites: 3,
      clean: 0,
      unverifiable: 0,
      skipped: 0,
      callSites: 5,
      astCallSites: 4,
      regexMatches: 1,
    });
    expect(progress).toEqual([
      'Listing repositories of acme on github',
      'Checking acme/admin',
      'Checking acme/svc',
      'Checking acme/web',
    ]);
  });

  it('scans a repository without a recognized root manifest with the regex fallback and reports low confidence', async () => {
    manifestByRepo.docs = ['README.md'];
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'docs', language: undefined })]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    expect(report.repositories[0]).toMatchObject({
      fullName: 'acme/docs',
      status: 'clean',
      language: 'unknown',
      scanner: 'regex',
      confidence: 'low',
      callSites: [],
    });
    expect(report.repositories[0]?.manifest).toBeUndefined();
    expect(report.skipped).toEqual([]);
    expect(scannerAvailable).toHaveBeenCalledWith('unknown');
    expect(findCallSites).toHaveBeenCalledWith(expect.any(String), [removedEmail], 'unknown');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toEqual({
      listed: 1,
      scanned: 1,
      withCallSites: 0,
      clean: 1,
      unverifiable: 0,
      skipped: 0,
      callSites: 0,
      astCallSites: 0,
      regexMatches: 0,
    });
  });

  it('reports regex fallback matches in a manifest-less repository as low-confidence call sites', async () => {
    manifestByRepo.site = ['README.md'];
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'site', language: undefined })]);
    findCallSites.mockImplementation(async (repoPath: string) => [
      makeSite(repoPath, 'public/app.js', 9, removedEmail),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const site = report.repositories[0];
    expect(site).toMatchObject({
      fullName: 'acme/site',
      status: 'call_sites',
      language: 'unknown',
      scanner: 'regex',
      confidence: 'low',
    });
    expect(site?.manifest).toBeUndefined();
    expect(site?.callSites).toEqual([
      {
        file: 'public/app.js',
        line: 9,
        target: 'email',
        changeType: 'property_removed',
        message: 'Property "email" was removed.',
      },
    ]);
    expect(findCallSites).toHaveBeenCalledWith(expect.any(String), [removedEmail], 'unknown');
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toEqual({
      listed: 1,
      scanned: 1,
      withCallSites: 1,
      clean: 0,
      unverifiable: 0,
      skipped: 0,
      callSites: 1,
      astCallSites: 0,
      regexMatches: 1,
    });
  });

  it('reports a manifest-less repository as unverifiable when the regex fallback cannot search the changes', async () => {
    manifestByRepo.docs = ['README.md'];
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'docs', language: undefined })]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [schemaRenamed] },
      { client, cloner, walker },
    );

    const docs = report.repositories[0];
    expect(docs).toMatchObject({
      fullName: 'acme/docs',
      status: 'unverifiable',
      language: 'unknown',
      scanner: 'regex',
      confidence: 'low',
    });
    expect(docs?.detail).toContain('the regex fallback cannot search these changes');
    expect(report.unverifiable).toEqual([{ fullName: 'acme/docs', detail: docs?.detail }]);
    expect(findCallSites).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toMatchObject({
      listed: 1,
      scanned: 0,
      clean: 0,
      unverifiable: 1,
      skipped: 0,
    });
  });

  it('reports a regex-scanned manifest repository as unverifiable when only schema_renamed changes are searched', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'svc' })]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [schemaRenamed] },
      { client, cloner, walker },
    );

    const svc = report.repositories[0];
    expect(svc).toMatchObject({
      fullName: 'acme/svc',
      status: 'unverifiable',
      manifest: 'go.mod',
      language: 'go',
      scanner: 'regex',
      confidence: 'high',
    });
    expect(svc?.detail).toContain('the regex fallback cannot search these changes');
    expect(findCallSites).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toMatchObject({ scanned: 0, clean: 0, unverifiable: 1 });
  });

  it('reports a Python repository as unverifiable when only schema_renamed changes are searched', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'admin' })]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [schemaRenamed] },
      { client, cloner, walker },
    );

    const admin = report.repositories[0];
    expect(admin).toMatchObject({
      fullName: 'acme/admin',
      status: 'unverifiable',
      manifest: 'requirements.txt',
      language: 'python',
      scanner: 'ast',
      confidence: 'high',
    });
    expect(admin?.detail).toContain('the python scanner cannot search these changes');
    expect(findCallSites).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toMatchObject({ scanned: 0, clean: 0, unverifiable: 1 });
  });

  it('reports clone failures as unverifiable with sanitized details and keeps scanning', async () => {
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'admin' }),
      repo({ name: 'web' }),
    ]);
    clone.mockImplementation(async (url: string) => {
      if (url.includes('/acme/web.git')) {
        throw new Error(
          'fatal: unable to access https://x-access-token:secret-token@github.com/acme/web.git: 403',
        );
      }
      const dir = mkdtempSync(join(tmpdir(), 'ripplefix-discover-'));
      dirs.push(dir);
      writeFileSync(join(dir, 'requirements.txt'), '');
      return dir;
    });
    findCallSites.mockImplementation(async (repoPath: string) => [
      makeSite(repoPath, 'app.py', 5, removedEmail),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const web = report.repositories.find(entry => entry.fullName === 'acme/web');
    expect(web?.status).toBe('unverifiable');
    expect(web?.detail).toMatch(/^clone failed: /);
    expect(web?.detail).toContain('https://github.com/acme/web.git');
    expect(web?.detail).not.toContain('secret-token');
    expect(web?.detail).not.toContain('x-access-token');
    expect(report.unverifiable).toEqual([{ fullName: 'acme/web', detail: web?.detail }]);
    const admin = report.repositories.find(entry => entry.fullName === 'acme/admin');
    expect(admin).toMatchObject({ status: 'call_sites', language: 'python' });
    expect(admin?.callSites[0]?.file).toBe('app.py');
    expect(report.summary).toEqual({
      listed: 2,
      scanned: 1,
      withCallSites: 1,
      clean: 0,
      unverifiable: 1,
      skipped: 0,
      callSites: 1,
      astCallSites: 1,
      regexMatches: 0,
    });
  });

  it('reports root read failures as unverifiable and cleans up the checkout', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'web' })]);
    clone.mockImplementation(async () => {
      const dir = join(
        tmpdir(),
        'ripplefix-discover-missing-' + String(Date.now()) + '-' + String(Math.random()),
      );
      dirs.push(dir);
      return dir;
    });

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const web = report.repositories[0];
    expect(web?.status).toBe('unverifiable');
    expect(web?.detail).toMatch(/^could not read the repository root: /);
    expect(report.summary.unverifiable).toBe(1);
    expect(scannerAvailable).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('reports scan failures as unverifiable, sanitizes credentials and cleans up', async () => {
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'web' })]);
    findCallSites.mockRejectedValue(new Error('boom ghp_abc123 github_pat_xyz ' + 'x'.repeat(400)));

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const web = report.repositories[0];
    expect(web?.status).toBe('unverifiable');
    expect(web?.detail?.startsWith('scan failed: boom [redacted] [redacted] ')).toBe(true);
    expect(web?.detail?.endsWith('...')).toBe(true);
    expect(web?.detail?.length).toBe('scan failed: '.length + 300);
    expect(web?.detail).not.toContain('ghp_abc123');
    expect(web?.detail).not.toContain('github_pat_xyz');
    expect(report.unverifiable[0]).toEqual({ fullName: 'acme/web', detail: web?.detail });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(report.summary).toMatchObject({ scanned: 0, clean: 0, unverifiable: 1 });
  });

  it('marks python repositories unverifiable when no python interpreter is available', async () => {
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'admin' }),
      repo({ name: 'web' }),
    ]);
    scannerAvailable.mockImplementation(async (language: string) => language !== 'python');
    findCallSites.mockImplementation(async (repoPath: string) => [
      makeSite(repoPath, 'src/client.ts', 4, removedEmail),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedEmail] },
      { client, cloner, walker },
    );

    const admin = report.repositories.find(entry => entry.fullName === 'acme/admin');
    expect(admin).toMatchObject({
      status: 'unverifiable',
      manifest: 'requirements.txt',
      language: 'python',
      scanner: 'ast',
    });
    expect(admin?.detail).toContain('python scanner is not available in this environment');
    expect(report.unverifiable).toEqual([{ fullName: 'acme/admin', detail: admin?.detail }]);
    expect(findCallSites).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'python');
    expect(cleanup).toHaveBeenCalledTimes(2);
    const web = report.repositories.find(entry => entry.fullName === 'acme/web');
    expect(web?.status).toBe('call_sites');
    expect(report.summary).toMatchObject({
      listed: 2,
      scanned: 1,
      withCallSites: 1,
      clean: 0,
      unverifiable: 1,
      skipped: 0,
    });
  });

  it('matches configured consumers by normalized slug and falls back to the main branch', async () => {
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web', defaultBranch: '', htmlUrl: 'not a url' }),
      repo({ name: 'admin' }),
    ]);
    findCallSites.mockImplementation(async (repoPath: string, _changes, language: string) =>
      language === 'typescript' ? [makeSite(repoPath, 'src/a.ts', 2, removedEmail)] : [],
    );

    const report = await discoverOrganization(
      {
        org: 'acme',
        changes: [removedEmail],
        configuredRepositories: ['https://github.com/ACME/Web/', 'not a repo'],
      },
      { client, cloner, walker },
    );

    const web = report.repositories.find(entry => entry.fullName === 'acme/web');
    expect(web?.configured).toBe(true);
    expect(web?.defaultBranch).toBe('main');
    const admin = report.repositories.find(entry => entry.fullName === 'acme/admin');
    expect(admin?.configured).toBe(false);
    expect(admin?.status).toBe('clean');
    expect(clone).toHaveBeenCalledWith(
      'https://x-access-token:secret-token@github.com/acme/web.git',
      'main',
    );
    expect(authenticatedRemoteUrl).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'github.com' }),
      'acme',
    );
    expect(report.summary).toMatchObject({ scanned: 2, withCallSites: 1, clean: 1 });
  });

  it('falls back to the path when a change has no property name', async () => {
    const removedWithoutProperty: BreakingChange = {
      type: 'property_removed',
      severity: 'breaking',
      path: '/users',
      message: 'A property was removed.',
      confidence: 100,
    };
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'web' })]);
    findCallSites.mockImplementation(async (repoPath: string, changes: BreakingChange[]) => [
      makeSite(repoPath, 'src/a.ts', 1, changes[0] ?? removedEmail),
    ]);

    const report = await discoverOrganization(
      { org: 'acme', changes: [removedWithoutProperty] },
      { client, cloner, walker },
    );

    expect(report.repositories[0]?.callSites[0]?.target).toBe('/users');
  });

  it('returns an empty report without a client when no change type is searchable', async () => {
    const report = await discoverOrganization({
      org: 'acme',
      changes: [
        endpointRemoved,
        {
          type: 'required_added',
          severity: 'breaking',
          message: 'Required field added.',
          confidence: 100,
        },
      ],
    });

    expect(report.searchableChanges).toBe(0);
    expect(report.changesConsidered).toBe(2);
    expect(report.repositories).toEqual([]);
    expect(report.skipped).toEqual([]);
    expect(report.unverifiable).toEqual([]);
    expect(report.limits).toHaveLength(5);
    expect(Number.isNaN(Date.parse(report.generatedAt))).toBe(false);
    expect(report.summary).toEqual({
      listed: 0,
      scanned: 0,
      withCallSites: 0,
      clean: 0,
      unverifiable: 0,
      skipped: 0,
      callSites: 0,
      astCallSites: 0,
      regexMatches: 0,
    });
  });

  it('requires a platform client when there are searchable changes', async () => {
    await expect(discoverOrganization({ org: 'acme', changes: [removedEmail] })).rejects.toThrow(
      'A platform client is required to list organization repositories.',
    );
  });

  it('propagates a repository listing failure before cloning anything', async () => {
    listOrganizationRepositories.mockRejectedValue(new Error('Not Found'));

    await expect(
      discoverOrganization({ org: 'acme', changes: [removedEmail] }, { client, cloner, walker }),
    ).rejects.toThrow('Not Found');
    expect(clone).not.toHaveBeenCalled();
  });
});

describe('isSearchableChange', () => {
  it('accepts only the change types the scanners can locate', () => {
    expect(SEARCHABLE_CHANGE_TYPES).toEqual([
      'property_removed',
      'property_renamed',
      'schema_renamed',
    ]);
    expect(isSearchableChange(removedEmail)).toBe(true);
    expect(isSearchableChange(renamedName)).toBe(true);
    expect(
      isSearchableChange({
        type: 'schema_renamed',
        severity: 'breaking',
        schema: 'User',
        message: 'Schema renamed.',
        confidence: 100,
      }),
    ).toBe(true);
    expect(isSearchableChange(endpointRemoved)).toBe(false);
    expect(
      isSearchableChange({
        type: 'type_changed',
        severity: 'breaking',
        message: 'Type changed.',
        confidence: 100,
      }),
    ).toBe(false);
  });
});

describe('buildDiscoveryLimits', () => {
  it('names the organization, platform and what discovery cannot see', () => {
    const limits = buildDiscoveryLimits('acme', 'github');
    const joined = limits.join('\n');

    expect(limits).toHaveLength(5);
    expect(joined).toContain('github organization "acme"');
    expect(joined).toContain('monorepo');
    expect(joined).toContain('default branch only');
    expect(joined).toContain('regex fallback');
    expect(joined).toContain('no recognized manifest');
    expect(joined).toContain('language "unknown" and confidence "low"');
    expect(joined).toContain('mjs,cjs');
    expect(joined).toContain('Python scanner and the regex fallback');
    expect(joined).toContain('schema_renamed');
    expect(joined).toContain('property_removed, property_renamed, schema_renamed');
  });
});
