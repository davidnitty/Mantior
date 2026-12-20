import { readdir } from 'node:fs/promises';

/** The scanner a detected language uses. */
export type ScannerKind = 'ast' | 'regex';

/** One entry at the root of a repository checkout. */
export interface RootEntry {
  name: string;
  kind: 'file' | 'directory';
}

/** The language a repository is scanned in, and the manifest that chose it. */
export interface DetectedManifest {
  language: string;
  manifest: string;
  scanner: ScannerKind;
}

const PYTHON_MANIFESTS = ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'];
const JAVA_MANIFESTS = ['pom.xml', 'build.gradle', 'build.gradle.kts'];
const RUBY_MANIFESTS = ['Gemfile'];

function fileNames(entries: readonly RootEntry[]): Set<string> {
  const files = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'file') {
      files.add(entry.name);
    }
  }
  return files;
}

/**
 * Decide the one language a repository is scanned in from the files at its
 * root. Manifests are authoritative over the host's language guess; the first
 * match in a fixed order wins so the result is deterministic for polyglot
 * repositories.
 */
export function detectManifest(entries: readonly RootEntry[]): DetectedManifest | undefined {
  const files = fileNames(entries);
  const hasTsConfig = [...files].some(
    name => name.startsWith('tsconfig') && name.endsWith('.json'),
  );
  if (files.has('package.json')) {
    return hasTsConfig
      ? { language: 'typescript', manifest: 'package.json', scanner: 'ast' }
      : { language: 'javascript', manifest: 'package.json', scanner: 'ast' };
  }
  if (hasTsConfig) {
    return { language: 'typescript', manifest: 'tsconfig.json', scanner: 'ast' };
  }
  for (const manifest of PYTHON_MANIFESTS) {
    if (files.has(manifest)) {
      return { language: 'python', manifest, scanner: 'ast' };
    }
  }
  if (files.has('go.mod')) {
    return { language: 'go', manifest: 'go.mod', scanner: 'regex' };
  }
  for (const manifest of JAVA_MANIFESTS) {
    if (files.has(manifest)) {
      return { language: 'java', manifest, scanner: 'regex' };
    }
  }
  for (const manifest of RUBY_MANIFESTS) {
    if (files.has(manifest)) {
      return { language: 'ruby', manifest, scanner: 'regex' };
    }
  }
  return undefined;
}

/** Read the root of a checkout, excluding .git. */
export async function readRootEntries(dir: string): Promise<RootEntry[]> {
  const items = await readdir(dir, { withFileTypes: true });
  const entries: RootEntry[] = [];
  for (const item of items) {
    if (item.name === '.git') {
      continue;
    }
    entries.push({ name: item.name, kind: item.isDirectory() ? 'directory' : 'file' });
  }
  return entries;
}

/**
 * Normalize a repository URL (or owner/name slug) to a lowercase owner/name
 * key for comparing configured consumers with discovered repositories.
 */
export function repoSlugFromUrl(repoUrl: string): string | undefined {
  const trimmed = repoUrl.trim().replace(/\/+$/, '');
  if (trimmed === '') {
    return undefined;
  }
  let pathPart: string;
  const scpLike = /^(?:ssh:\/\/)?git@[^:/]+[:/](.+)$/i.exec(trimmed);
  if (scpLike !== null) {
    pathPart = scpLike[1] ?? '';
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname.replace(/^\/+/, '');
    } catch {
      return undefined;
    }
  } else {
    pathPart = trimmed;
  }
  pathPart = pathPart.replace(/\.git$/i, '');
  const segments = pathPart.split('/').filter(segment => segment !== '');
  if (segments.length < 2) {
    return undefined;
  }
  return (segments[0] + '/' + segments[1]).toLowerCase();
}
