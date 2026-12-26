import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { logger } from '../logger';

/** The config file Ripplefix looks for when no path is given. */
export const DEFAULT_CONFIG_FILENAME = 'ripplefix.yaml';
/** The pre-rename config filename, still read when no ripplefix.yaml exists. */
export const LEGACY_CONFIG_FILENAME = 'mantior.yaml';

const warned = new Set<string>();

/** Log a deprecation warning once per process for each legacy name. */
export function warnLegacyOnce(key: string, message: string): void {
  if (warned.has(key)) {
    return;
  }
  warned.add(key);
  logger.warn(message);
}

/** Clear the warning dedupe set (tests only). */
export function resetLegacyWarnings(): void {
  warned.clear();
}

/**
 * Read a renamed environment variable, falling back to its pre-rename name
 * with a deprecation warning. An empty value counts as unset.
 */
export function readEnvWithLegacy(
  name: string,
  legacyName: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { warn?: boolean } = {},
): string | undefined {
  const current = env[name];
  if (current !== undefined && current !== '') {
    return current;
  }
  const legacy = env[legacyName];
  if (legacy !== undefined && legacy !== '') {
    if (options.warn !== false) {
      warnLegacyOnce(legacyName, `${legacyName} is deprecated; use ${name} instead.`);
    }
    return legacy;
  }
  return undefined;
}

/**
 * Resolve the config path: an explicit path wins, then RIPPLEFIX_CONFIG,
 * then the legacy MANTIOR_CONFIG, then ripplefix.yaml in the cwd, then a
 * legacy mantior.yaml in the cwd (with a deprecation warning). When nothing
 * exists, the ripplefix.yaml path is returned so the error names the new file.
 */
export function resolveConfigPath(explicit?: string): string {
  const cwd = process.cwd();
  if (explicit !== undefined && explicit.trim() !== '') {
    return resolve(cwd, explicit);
  }
  const envPath = readEnvWithLegacy('RIPPLEFIX_CONFIG', 'MANTIOR_CONFIG');
  if (envPath !== undefined) {
    return resolve(cwd, envPath);
  }
  const current = resolve(cwd, DEFAULT_CONFIG_FILENAME);
  if (existsSync(current)) {
    return current;
  }
  const legacy = resolve(cwd, LEGACY_CONFIG_FILENAME);
  if (existsSync(legacy)) {
    warnLegacyOnce(
      LEGACY_CONFIG_FILENAME,
      `${LEGACY_CONFIG_FILENAME} is deprecated; rename it to ${DEFAULT_CONFIG_FILENAME}.`,
    );
    return legacy;
  }
  return current;
}
