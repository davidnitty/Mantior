import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from '@jest/globals';

import { detectManifest, readRootEntries, repoSlugFromUrl, type RootEntry } from '../manifest';

function file(name: string): RootEntry {
  return { name, kind: 'file' };
}

function directory(name: string): RootEntry {
  return { name, kind: 'directory' };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('detectManifest', () => {
  it('detects typescript from package.json with a tsconfig', () => {
    expect(detectManifest([file('package.json'), file('tsconfig.json'), directory('src')])).toEqual(
      {
        language: 'typescript',
        manifest: 'package.json',
        scanner: 'ast',
      },
    );
  });

  it('detects javascript from package.json alone', () => {
    expect(detectManifest([file('package.json')])).toEqual({
      language: 'javascript',
      manifest: 'package.json',
      scanner: 'ast',
    });
  });

  it('detects typescript from a tsconfig variant without package.json', () => {
    expect(detectManifest([file('tsconfig.build.json'), directory('src')])).toEqual({
      language: 'typescript',
      manifest: 'tsconfig.json',
      scanner: 'ast',
    });
  });

  it('detects every python manifest', () => {
    for (const manifest of [
      'pyproject.toml',
      'requirements.txt',
      'setup.py',
      'setup.cfg',
      'Pipfile',
    ]) {
      expect(detectManifest([file(manifest)])).toEqual({
        language: 'python',
        manifest,
        scanner: 'ast',
      });
    }
  });

  it('uses python manifest priority order', () => {
    expect(
      detectManifest([file('Pipfile'), file('requirements.txt'), file('pyproject.toml')]),
    ).toEqual({
      language: 'python',
      manifest: 'pyproject.toml',
      scanner: 'ast',
    });
  });

  it('detects go, java and ruby as regex-scanned languages', () => {
    expect(detectManifest([file('go.mod')])).toEqual({
      language: 'go',
      manifest: 'go.mod',
      scanner: 'regex',
    });
    expect(detectManifest([file('pom.xml')])).toEqual({
      language: 'java',
      manifest: 'pom.xml',
      scanner: 'regex',
    });
    expect(detectManifest([file('build.gradle.kts')])).toEqual({
      language: 'java',
      manifest: 'build.gradle.kts',
      scanner: 'regex',
    });
    expect(detectManifest([file('build.gradle')])).toEqual({
      language: 'java',
      manifest: 'build.gradle',
      scanner: 'regex',
    });
    expect(detectManifest([file('Gemfile')])).toEqual({
      language: 'ruby',
      manifest: 'Gemfile',
      scanner: 'regex',
    });
  });

  it('prefers javascript and typescript over python in polyglot repositories', () => {
    expect(detectManifest([file('requirements.txt'), file('package.json')])?.language).toBe(
      'javascript',
    );
    expect(detectManifest([file('go.mod'), file('tsconfig.json')])?.language).toBe('typescript');
  });

  it('ignores directories named like manifests', () => {
    expect(
      detectManifest([directory('package.json'), directory('go.mod'), directory('Gemfile')]),
    ).toBeUndefined();
  });

  it('returns undefined when the root has no recognized manifest', () => {
    expect(detectManifest([file('README.md'), directory('src')])).toBeUndefined();
    expect(detectManifest([])).toBeUndefined();
  });
});

describe('readRootEntries', () => {
  it('reads root entries and excludes .git', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ripplefix-manifest-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, '.git'));
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'tsconfig.json'), '{}');

    const entries = await readRootEntries(dir);
    const byName = new Map(entries.map(entry => [entry.name, entry.kind]));

    expect(byName.get('package.json')).toBe('file');
    expect(byName.get('tsconfig.json')).toBe('file');
    expect(byName.get('src')).toBe('directory');
    expect(byName.has('.git')).toBe(false);
    expect(entries).toHaveLength(3);
  });
});

describe('repoSlugFromUrl', () => {
  it('normalizes https, ssh and bare slugs to a lowercase owner/name key', () => {
    expect(repoSlugFromUrl('https://github.com/Acme/Web.git')).toBe('acme/web');
    expect(repoSlugFromUrl('https://github.com/Acme/Web/')).toBe('acme/web');
    expect(repoSlugFromUrl('git@github.com:Acme/Web.git')).toBe('acme/web');
    expect(repoSlugFromUrl('ssh://git@github.com/Acme/Web.git')).toBe('acme/web');
    expect(repoSlugFromUrl('https://github.acme.com/acme/web')).toBe('acme/web');
    expect(repoSlugFromUrl('acme/web')).toBe('acme/web');
    expect(repoSlugFromUrl('  acme/web.git  ')).toBe('acme/web');
  });

  it('returns undefined for inputs without an owner and repository', () => {
    expect(repoSlugFromUrl('')).toBeUndefined();
    expect(repoSlugFromUrl('   ')).toBeUndefined();
    expect(repoSlugFromUrl('https://github.com/acme')).toBeUndefined();
    expect(repoSlugFromUrl('web')).toBeUndefined();
    expect(repoSlugFromUrl('https://')).toBeUndefined();
  });
});
