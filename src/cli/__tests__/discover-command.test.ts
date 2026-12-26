import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { load } from 'js-yaml';

import { loadConfig } from '../../config/loader';
import type { BreakingChange } from '../../diff/engine';
import type { DiscoveryCloner, DiscoveryWalker } from '../../discover/organization-discovery';
import type {
  OrganizationDiscoveryClient,
  OrganizationRepository,
  RepoRef,
} from '../../platforms/platform';
import type { CallSite } from '../../scanner/ast-walker';
import {
  discoverCommand,
  type DiscoverCliReport,
  type DiscoverCommandDeps,
} from '../discover-command';

const removedEmail: BreakingChange = {
  type: 'property_removed',
  severity: 'breaking',
  path: '/users',
  property: 'email',
  message: 'Property "email" was removed.',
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
): CallSite {
  return {
    file: join(repoPath, filePath),
    line,
    column: 1,
    node: null,
    change,
    matchText: change.property ?? 'match',
    context: { surroundingCode: '', objectChain: [] },
  };
}

function configYaml(options: { withConsumer?: boolean; token?: boolean } = {}): string {
  const lines = [
    'api:',
    '  name: Acme API',
    '  spec: ./openapi-new.yaml',
    '  reference_url: ./openapi-old.yaml',
  ];
  if (options.withConsumer !== false) {
    lines.push(
      'consumers:',
      '  - repo: https://github.com/acme/web.git',
      '    branch: main',
      '    language: typescript',
    );
  } else {
    lines.push('consumers: []');
  }
  if (options.token !== false) {
    lines.push('security:', '  github_token: test-token');
  }
  lines.push('rules:', '  auto_pr: false');
  return lines.join('\n') + '\n';
}

function stripAnsi(line: string): string {
  return line.replace(new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g'), '');
}

const compare = jest.fn<(reference: string, spec: string) => Promise<BreakingChange[]>>();
const listOrganizationRepositories = jest.fn<(org: string) => Promise<OrganizationRepository[]>>();
const authenticatedRemoteUrl = jest.fn<(ref: RepoRef, owner: string) => string>();
const clone = jest.fn<(url: string, branch: string) => Promise<string>>();
const cleanup = jest.fn<(dir: string) => Promise<void>>();
const findCallSites =
  jest.fn<(repoPath: string, changes: BreakingChange[], language: string) => Promise<CallSite[]>>();
const scannerAvailable = jest.fn<(language: string) => Promise<boolean>>();
const confirm = jest.fn<(question: string) => Promise<boolean>>();
const log = jest.fn<(line: string) => void>();

describe('discoverCommand', () => {
  let testDir: string;
  let configPath: string;
  let dirs: string[];
  let repoByDir: Map<string, string>;
  let manifestByRepo: Record<string, string[]>;
  let client: OrganizationDiscoveryClient;
  let cloner: DiscoveryCloner;
  let walker: DiscoveryWalker;

  function writeConfig(contents?: string): string {
    const written = contents ?? configYaml();
    writeFileSync(configPath, written, 'utf8');
    return written;
  }

  function baseDeps(overrides: DiscoverCommandDeps = {}): DiscoverCommandDeps {
    return {
      compare,
      client,
      cloner,
      walker,
      confirm,
      log,
      isTTY: false,
      ...overrides,
    };
  }

  function output(): string {
    return log.mock.calls.map(call => stripAnsi(String(call[0]))).join('\n');
  }

  function wireCallSites(): void {
    findCallSites.mockImplementation(async (repoPath: string) => {
      const name = repoByDir.get(repoPath);
      if (name === 'web') {
        return [makeSite(repoPath, 'src/client.ts', 12, removedEmail)];
      }
      if (name === 'admin') {
        return [makeSite(repoPath, 'app/http.py', 7, removedEmail)];
      }
      if (name === 'svc') {
        return [makeSite(repoPath, 'client/api.go', 11, removedEmail)];
      }
      return [];
    });
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-discover-cli-'));
    configPath = join(testDir, 'ripplefix.yaml');
    dirs = [];
    repoByDir = new Map();
    manifestByRepo = {
      web: ['package.json', 'tsconfig.json'],
      admin: ['requirements.txt'],
      svc: ['go.mod'],
      docs: ['README.md'],
      pkg: ['package.json'],
    };
    compare.mockResolvedValue([removedEmail]);
    listOrganizationRepositories.mockResolvedValue([]);
    authenticatedRemoteUrl.mockImplementation(
      (ref: RepoRef, _owner: string) =>
        'https://x-access-token:secret-token@github.com/' + ref.fullPath + '.git',
    );
    clone.mockImplementation(async (url: string) => {
      if (url.includes('/acme/broken')) {
        throw new Error('fatal: repository not found');
      }
      const dir = mkdtempSync(join(tmpdir(), 'ripplefix-discover-cli-clone-'));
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
    confirm.mockResolvedValue(false);
    client = { listOrganizationRepositories, authenticatedRemoteUrl };
    cloner = { clone, cleanup };
    walker = { findCallSites, scannerAvailable };
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
    for (const dir of dirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints a JSON report and leaves ripplefix.yaml untouched', async () => {
    const original = writeConfig(configYaml());
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin', defaultBranch: 'develop', htmlUrl: 'https://github.com/acme/admin/' }),
      repo({ name: 'docs' }),
    ]);
    wireCallSites();

    const report = await discoverCommand(
      { org: 'acme', config: configPath, json: true },
      baseDeps(),
    );

    expect(log).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(log.mock.calls[0]?.[0] ?? '') as DiscoverCliReport;
    expect(parsed.org).toBe('acme');
    expect(parsed.platform).toBe('github');
    expect(parsed.configPath).toBe(configPath);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.write).toBeNull();
    expect(parsed.searchableChanges).toBe(1);
    expect(parsed.changesConsidered).toBe(1);
    expect(parsed.consumersToAdd).toEqual([
      {
        repo: 'https://github.com/acme/admin.git',
        branch: 'develop',
        language: 'python',
        platform: 'github',
      },
    ]);
    expect(parsed.summary).toEqual({
      listed: 3,
      scanned: 3,
      withCallSites: 2,
      clean: 1,
      unverifiable: 0,
      skipped: 0,
      callSites: 2,
      astCallSites: 2,
      regexMatches: 0,
    });
    const docs = parsed.repositories.find(entry => entry.fullName === 'acme/docs');
    expect(docs).toMatchObject({
      status: 'clean',
      language: 'unknown',
      scanner: 'regex',
      confidence: 'low',
      callSites: [],
    });
    expect(docs?.manifest).toBeUndefined();
    expect(parsed.repositories.find(entry => entry.fullName === 'acme/web')?.configured).toBe(true);
    expect(parsed.repositories.find(entry => entry.fullName === 'acme/admin')?.configured).toBe(
      false,
    );
    expect(parsed.limits).toHaveLength(5);
    expect(compare).toHaveBeenCalledWith(
      expect.stringContaining('openapi-old.yaml'),
      expect.stringContaining('openapi-new.yaml'),
    );
    expect(report.consumersToAdd).toHaveLength(1);
    expect(readFileSync(configPath, 'utf8')).toBe(original);
  });

  it('prints the blast-radius report with limits and a --write hint without prompting off a TTY', async () => {
    writeConfig();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin' }),
      repo({ name: 'svc' }),
      repo({ name: 'broken' }),
    ]);
    wireCallSites();

    const report = await discoverCommand({ org: 'acme', config: configPath }, baseDeps());

    const text = output();
    expect(text).toContain('Ripplefix Discover - organization acme on github');
    expect(text).toContain(
      'Repositories: 4 listed · 3 scanned · 3 with call sites · 0 clean · 1 unverifiable · 0 skipped',
    );
    expect(text).toContain(
      'Call sites: 2 AST-confirmed · 1 regex fallback match(es) needing review',
    );
    expect(text).toContain('acme/web');
    expect(text).toContain('already in ripplefix.yaml');
    expect(text).toContain('AST-confirmed');
    expect(text).toContain('regex fallback - review');
    expect(text).toContain('src/client.ts:12');
    expect(text).toContain('Unverifiable (1)');
    expect(text).toContain('acme/broken - clone failed: fatal: repository not found');
    expect(text).toContain('What this report cannot see:');
    expect(text).toContain('--write to add the 2 discovered consumer(s) to ripplefix.yaml');
    expect(text).toContain('... Checking acme/web');
    expect(confirm).not.toHaveBeenCalled();
    expect(report.write).toBeNull();
    expect(report.consumersToAdd).toHaveLength(2);
  });

  it('--write adds only unconfigured consumers and preserves the rest of the config', async () => {
    writeConfig();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin', defaultBranch: 'develop' }),
    ]);
    wireCallSites();

    const report = await discoverCommand(
      { org: 'acme', config: configPath, write: true },
      baseDeps(),
    );

    expect(report.write).toEqual({ performed: true, path: configPath, added: 1, existing: 0 });
    expect(output()).toContain('Added 1 consumer(s) to ' + configPath);
    expect(output()).toContain('comments are not preserved');
    const config = loadConfig(configPath);
    expect(config.consumers).toEqual([
      { repo: 'https://github.com/acme/web.git', branch: 'main', language: 'typescript' },
      {
        repo: 'https://github.com/acme/admin.git',
        branch: 'develop',
        language: 'python',
        platform: 'github',
      },
    ]);
    expect(config.rules.auto_pr).toBe(false);
    expect(config.api.name).toBe('Acme API');
    const parsed = load(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(parsed.security).toEqual({ github_token: 'test-token' });
    expect(parsed.rules).toEqual({ auto_pr: false });

    log.mockClear();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin' }),
    ]);
    const rerun = await discoverCommand(
      { org: 'acme', config: configPath, write: true },
      baseDeps(),
    );
    expect(rerun.consumersToAdd).toEqual([]);
    expect(rerun.write).toEqual({ performed: false, path: configPath, added: 0, existing: 0 });
    expect(output()).toContain('No new consumers to add; ripplefix.yaml is unchanged.');
  });

  it('flags manifest-less repositories as low confidence and can write language unknown', async () => {
    writeConfig(configYaml({ withConsumer: false }));
    manifestByRepo.site = ['README.md'];
    manifestByRepo.docs = ['README.md'];
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'site', language: undefined }),
      repo({ name: 'docs', language: undefined }),
    ]);
    findCallSites.mockImplementation(async (repoPath: string) =>
      repoByDir.get(repoPath) === 'site'
        ? [makeSite(repoPath, 'public/app.js', 9, removedEmail)]
        : [],
    );

    const report = await discoverCommand(
      { org: 'acme', config: configPath, write: true },
      baseDeps(),
    );

    expect(report.consumersToAdd).toEqual([
      {
        repo: 'https://github.com/acme/site.git',
        branch: 'main',
        language: 'unknown',
        platform: 'github',
      },
    ]);
    const text = output();
    expect(text).toContain(
      'Low confidence: 2 without a recognized root manifest (language: unknown, regex fallback) - review before trusting clean results',
    );
    expect(text).toContain('regex fallback (low confidence) - review');
    expect(text).toContain('https://github.com/acme/site.git (low confidence)');
    expect(text).toContain('Scanned with no matching call sites: acme/docs (low confidence)');
    expect(loadConfig(configPath).consumers).toEqual([
      {
        repo: 'https://github.com/acme/site.git',
        branch: 'main',
        language: 'unknown',
        platform: 'github',
      },
    ]);
  });

  it('does not count an unverifiable manifest-less repository as scanned in the low-confidence line', async () => {
    writeConfig();
    manifestByRepo.docs = ['README.md'];
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'docs', language: undefined })]);
    compare.mockResolvedValue([schemaRenamed]);

    const report = await discoverCommand({ org: 'acme', config: configPath }, baseDeps());

    expect(report.repositories[0]).toMatchObject({
      fullName: 'acme/docs',
      status: 'unverifiable',
      language: 'unknown',
      scanner: 'regex',
      confidence: 'low',
    });
    expect(report.summary).toMatchObject({ scanned: 0, clean: 0, unverifiable: 1 });
    expect(report.consumersToAdd).toEqual([]);
    const text = output();
    expect(text).toContain('Low confidence: 1 without a recognized root manifest');
    expect(text).toContain('Unverifiable (1)');
    expect(text).toContain('acme/docs - the regex fallback cannot search these changes');
    expect(confirm).not.toHaveBeenCalled();
  });

  it('prompts on a TTY and writes when the user confirms', async () => {
    const original = writeConfig();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin' }),
    ]);
    wireCallSites();
    confirm.mockResolvedValue(true);

    const report = await discoverCommand(
      { org: 'acme', config: configPath },
      baseDeps({ isTTY: true }),
    );

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      'Add 1 discovered consumer(s) to ' + configPath + '? [y/N] ',
    );
    expect(report.write).toEqual({ performed: true, path: configPath, added: 1, existing: 0 });
    expect(readFileSync(configPath, 'utf8')).not.toBe(original);
    expect(loadConfig(configPath).consumers).toHaveLength(2);
    expect(output()).toContain('Added 1 consumer(s) to ' + configPath);
  });

  it('leaves the config unchanged when the prompt is declined', async () => {
    const original = writeConfig();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin' }),
    ]);
    wireCallSites();
    confirm.mockResolvedValue(false);

    const report = await discoverCommand(
      { org: 'acme', config: configPath },
      baseDeps({ isTTY: true }),
    );

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(report.write).toBeNull();
    expect(readFileSync(configPath, 'utf8')).toBe(original);
    expect(output()).toContain(
      'Run ripplefix discover --org acme --write to add the 1 discovered consumer(s) to ripplefix.yaml.',
    );
    expect(output()).not.toContain('Added ');
  });

  it('does not prompt when no consumers were discovered', async () => {
    const original = writeConfig();
    listOrganizationRepositories.mockResolvedValue([repo({ name: 'web' }), repo({ name: 'pkg' })]);
    findCallSites.mockImplementation(async (repoPath: string) =>
      repoByDir.get(repoPath) === 'web' ? [makeSite(repoPath, 'src/a.ts', 1, removedEmail)] : [],
    );

    const report = await discoverCommand(
      { org: 'acme', config: configPath },
      baseDeps({ isTTY: true }),
    );

    expect(report.consumersToAdd).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(report.write).toBeNull();
    expect(readFileSync(configPath, 'utf8')).toBe(original);
    expect(output()).toContain('Scanned with no matching call sites: acme/pkg');
    expect(output()).not.toContain('--write');
  });

  it('includes the write result in the JSON document and prints nothing else', async () => {
    writeConfig();
    listOrganizationRepositories.mockResolvedValue([
      repo({ name: 'web' }),
      repo({ name: 'admin' }),
    ]);
    wireCallSites();

    const report = await discoverCommand(
      { org: 'acme', config: configPath, json: true, write: true },
      baseDeps(),
    );

    expect(log).toHaveBeenCalledTimes(1);
    const raw = log.mock.calls[0]?.[0] ?? '';
    const parsed = JSON.parse(raw) as DiscoverCliReport;
    expect(parsed.write).toEqual({ performed: true, path: configPath, added: 1, existing: 0 });
    expect(parsed.consumersToAdd).toHaveLength(1);
    expect(report.write?.performed).toBe(true);
    expect(loadConfig(configPath).consumers).toHaveLength(2);
    expect(raw).not.toContain('Ripplefix Discover');
  });

  it('warns and skips listing when the diff has no searchable changes', async () => {
    const githubToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      writeConfig(configYaml({ token: false }));
      compare.mockResolvedValue([endpointRemoved]);

      const report = await discoverCommand(
        { org: 'acme', config: configPath, json: true },
        baseDeps({ client: undefined, cloner: undefined, walker: undefined }),
      );

      expect(report.searchableChanges).toBe(0);
      expect(report.summary.listed).toBe(0);
      expect(report.repositories).toEqual([]);
      expect(report.consumersToAdd).toEqual([]);
      expect(report.write).toBeNull();
      expect(report.warnings).toEqual([
        'No scanner-searchable changes are in the API diff (searched: property_removed, property_renamed, schema_renamed); no repositories were listed or scanned.',
      ]);
      expect(log).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(log.mock.calls[0]?.[0] ?? '') as DiscoverCliReport;
      expect(parsed.warnings).toHaveLength(1);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      if (githubToken !== undefined) {
        process.env.GITHUB_TOKEN = githubToken;
      } else {
        delete process.env.GITHUB_TOKEN;
      }
    }
  });

  describe('validation and failures', () => {
    it('rejects a missing or malformed organization name', async () => {
      writeConfig();
      await expect(discoverCommand({ config: configPath }, baseDeps())).rejects.toThrow(
        '--org <org> is required and must be a GitHub organization name',
      );
      await expect(
        discoverCommand({ org: 'bad org!', config: configPath }, baseDeps()),
      ).rejects.toThrow('--org <org> is required and must be a GitHub organization name');
      await expect(
        discoverCommand({ org: '-acme', config: configPath }, baseDeps()),
      ).rejects.toThrow(/--org <org> is required/);
      expect(compare).not.toHaveBeenCalled();
    });

    it('rejects unsupported platforms', async () => {
      writeConfig();
      await expect(
        discoverCommand({ org: 'acme', platform: 'gitlab', config: configPath }, baseDeps()),
      ).rejects.toThrow(
        'Organization discovery supports --platform github today (requested "gitlab").',
      );
    });

    it('reports a missing config file', async () => {
      const missing = join(testDir, 'missing.yaml');
      await expect(discoverCommand({ org: 'acme', config: missing }, baseDeps())).rejects.toThrow(
        /Could not load .*missing\.yaml/,
      );
    });

    it('wraps API diff failures', async () => {
      writeConfig();
      compare.mockRejectedValue(new Error('fetch failed'));
      await expect(
        discoverCommand({ org: 'acme', config: configPath }, baseDeps()),
      ).rejects.toThrow('Could not compute the API diff: fetch failed');
    });

    it('wraps repository listing failures', async () => {
      writeConfig();
      listOrganizationRepositories.mockRejectedValue(new Error('Not Found'));
      await expect(
        discoverCommand({ org: 'acme', config: configPath }, baseDeps()),
      ).rejects.toThrow('Discovery on acme failed: Not Found');
    });

    it('reports a missing GitHub token for organization discovery', async () => {
      const githubToken = process.env.GITHUB_TOKEN;
      delete process.env.GITHUB_TOKEN;
      try {
        writeConfig(configYaml({ token: false }));
        await expect(
          discoverCommand({ org: 'acme', config: configPath }, baseDeps({ client: undefined })),
        ).rejects.toThrow(
          'No GitHub token configured for organization discovery. Set GITHUB_TOKEN or security.github_token in ripplefix.yaml.',
        );
      } finally {
        if (githubToken !== undefined) {
          process.env.GITHUB_TOKEN = githubToken;
        } else {
          delete process.env.GITHUB_TOKEN;
        }
      }
    });
  });
});
