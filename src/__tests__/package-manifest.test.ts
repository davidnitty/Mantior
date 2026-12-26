import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from '@jest/globals';

interface PackageManifest {
  name: string;
  version: string;
  bin?: Record<string, string>;
  files?: string[];
}

const repoRoot = process.cwd();
const manifest = JSON.parse(
  readFileSync(join(repoRoot, 'package.json'), 'utf-8'),
) as PackageManifest;
const binTarget = manifest.bin?.ripplefix ?? '';
const legacyBinTarget = manifest.bin?.mantior ?? '';

describe('package manifest', () => {
  it('declares the ripplefix binary and keeps the mantior alias', () => {
    expect(manifest.name).toBe('ripplefix');
    expect(binTarget).toBe('dist/index.js');
    // Pre-rename installs and scripts still call `mantior`; the alias points at
    // the same entrypoint and can be removed in a later major release.
    expect(legacyBinTarget).toBe('dist/index.js');
  });

  it('keeps the bin entry valid for npm 11 normalisation', () => {
    // npm 11 drops bin entries whose path starts with ./ and reports
    // "bin[ripplefix] script name dist/index.js was invalid and removed",
    // which would publish a package without the ripplefix command.
    expect(binTarget.startsWith('./')).toBe(false);
  });

  it('ships the CLI entrypoint with a node shebang', () => {
    const source = readFileSync(join(repoRoot, 'src', 'index.ts'), 'utf-8');
    expect(source.startsWith('#!/usr/bin/env node')).toBe(true);
  });

  it('ships the built entrypoint with a node shebang when dist exists', () => {
    const built = join(repoRoot, 'dist', 'index.js');
    if (!existsSync(built)) {
      return;
    }
    expect(readFileSync(built, 'utf-8').startsWith('#!/usr/bin/env node')).toBe(true);
  });
});
