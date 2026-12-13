import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { load as loadYaml } from 'js-yaml';

import { logger } from '../logger';

import { validateConfig, type ParsedMantiorConfig } from './schema';
export type { ValidationStepConfig } from './schema';

// ──────────────────────────────────────────────
// CONFIG TYPE
// ──────────────────────────────────────────────

/**
 * The Mantior config, as parsed by the loader. The shape is owned by
 * `src/config/schema.ts`; this file only deals with YAML, env interpolation,
 * relative-path resolution and stable fingerprints.
 */
export type MantiorConfig = ParsedMantiorConfig;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// ──────────────────────────────────────────────
// LOADER
// ──────────────────────────────────────────────

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function interpolateEnv(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!ENV_PATTERN.test(value)) {
      return value;
    }
    ENV_PATTERN.lastIndex = 0;
    return value.replace(ENV_PATTERN, (match: string, name: string) => process.env[name] ?? match);
  }
  if (Array.isArray(value)) {
    return value.map(entry => interpolateEnv(entry));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      result[key] = interpolateEnv(entry);
    }
    return result;
  }
  return value;
}

/**
 * Load and validate mantior.yaml. Relative spec paths resolve against the
 * config file's directory, so the CLI works from any cwd (fixes the E2E
 * fixture which references specs by absolute path).
 */
export function loadConfig(
  configPath = process.env.MANTIOR_CONFIG ?? 'mantior.yaml',
): MantiorConfig {
  const absolutePath = resolve(process.cwd(), configPath);
  if (!existsSync(absolutePath)) {
    throw new ConfigError(`Config file not found: ${absolutePath}`);
  }

  let raw: unknown;
  try {
    raw = loadYaml(readFileSync(absolutePath, 'utf8'));
  } catch (error) {
    throw new ConfigError(
      `Failed to parse ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const interpolated = interpolateEnv(raw ?? {}) as Record<string, unknown>;
  const baseDir = dirOf(absolutePath);
  const document = resolveReferences(interpolated, baseDir);

  const result = validateConfig(document);
  if (!result.ok) {
    const summary = result.errors.map(err => `  - ${err.path}: ${err.message}`).join('\n');
    throw new ConfigError(`Invalid config ${absolutePath}:\n${summary}`);
  }

  return result.config;
}

/**
 * Stable fingerprint of a config file, stored on scan records. A config that
 * cannot be read still needs a stable fingerprint - otherwise the scan that
 * failed *because* the config was missing could never be recorded.
 */
export function configHash(configPath: string): string {
  try {
    return createHash('sha1').update(readFileSync(configPath)).digest('hex').slice(0, 16);
  } catch {
    return createHash('sha1').update(`missing:${configPath}`).digest('hex').slice(0, 16);
  }
}

/**
 * Walk the document and rewrite relative spec/reference paths against the
 * config file's directory. Absolute paths, URLs and home-expanded paths
 * pass through unchanged.
 */
function resolveReferences(value: unknown, baseDir: string): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(entry => resolveReferences(entry, baseDir));
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if ((key === 'spec' || key === 'reference_url') && typeof entry === 'string') {
      out[key] = resolveReference(entry, baseDir);
    } else {
      out[key] = resolveReferences(entry, baseDir);
    }
  }
  return out;
}

/** Resolve a single spec/reference path. */
function resolveReference(reference: string, baseDir: string): string {
  if (/^https?:\/\//.test(reference) || reference.startsWith('~')) {
    return reference;
  }
  if (reference.startsWith('/') || /^[A-Za-z]:[\\/]/.test(reference)) {
    return reference;
  }
  return `${baseDir}/${reference}`;
}

function dirOf(filePath: string): string {
  return filePath.replace(/[\\/][^\\/]*$/, '');
}

// Re-export for callers that want the logger to know the config resolved.
export function logConfigSummary(config: MantiorConfig): void {
  logger.info(
    `Loaded config: api=${config.api.name}, consumers=${config.consumers.length}, mappings=${config.mappings.length}`,
  );
}
