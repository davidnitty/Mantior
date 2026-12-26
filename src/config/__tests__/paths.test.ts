import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { logger } from '../../logger';
import { readEnvWithLegacy, resetLegacyWarnings, resolveConfigPath } from '../paths';

describe('config/paths compatibility', () => {
  let testDir: string;
  let originalCwd: string;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    originalCwd = process.cwd();
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-paths-'));
    process.chdir(testDir);
    resetLegacyWarnings();
    delete process.env.RIPPLEFIX_CONFIG;
    delete process.env.MANTIOR_CONFIG;
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.RIPPLEFIX_CONFIG;
    delete process.env.MANTIOR_CONFIG;
    warnSpy.mockRestore();
    resetLegacyWarnings();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('prefers an explicit path over env and cwd files', () => {
    writeFileSync(join(testDir, 'ripplefix.yaml'), 'api: {}\n', 'utf8');
    process.env.RIPPLEFIX_CONFIG = './from-env.yaml';
    expect(resolveConfigPath('./explicit.yaml')).toBe(join(testDir, 'explicit.yaml'));
  });

  it('uses RIPPLEFIX_CONFIG when no explicit path is given', () => {
    process.env.RIPPLEFIX_CONFIG = './from-env.yaml';
    expect(resolveConfigPath()).toBe(join(testDir, 'from-env.yaml'));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('falls back to the legacy MANTIOR_CONFIG with a deprecation warning', () => {
    process.env.MANTIOR_CONFIG = './legacy.yaml';
    expect(resolveConfigPath()).toBe(join(testDir, 'legacy.yaml'));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('MANTIOR_CONFIG');
  });

  it('prefers ripplefix.yaml when both config files exist', () => {
    writeFileSync(join(testDir, 'ripplefix.yaml'), 'api: {}\n', 'utf8');
    writeFileSync(join(testDir, 'mantior.yaml'), 'api: {}\n', 'utf8');
    expect(resolveConfigPath()).toBe(join(testDir, 'ripplefix.yaml'));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('reads a legacy mantior.yaml with a deprecation warning when no ripplefix.yaml exists', () => {
    writeFileSync(join(testDir, 'mantior.yaml'), 'api: {}\n', 'utf8');
    expect(resolveConfigPath()).toBe(join(testDir, 'mantior.yaml'));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain('mantior.yaml');
  });

  it('returns the ripplefix.yaml path when nothing exists so errors name the new file', () => {
    expect(resolveConfigPath()).toBe(join(testDir, 'ripplefix.yaml'));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('readEnvWithLegacy prefers the new name, falls back to the legacy name, and treats empty as unset', () => {
    expect(
      readEnvWithLegacy('RIPPLEFIX_X', 'MANTIOR_X', { RIPPLEFIX_X: 'new', MANTIOR_X: 'old' }),
    ).toBe('new');
    expect(readEnvWithLegacy('RIPPLEFIX_X', 'MANTIOR_X', { MANTIOR_X: 'old' })).toBe('old');
    expect(
      readEnvWithLegacy('RIPPLEFIX_X', 'MANTIOR_X', { RIPPLEFIX_X: '', MANTIOR_X: 'old' }),
    ).toBe('old');
    expect(readEnvWithLegacy('RIPPLEFIX_X', 'MANTIOR_X', {})).toBeUndefined();
  });
});
