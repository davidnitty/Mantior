import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { load as loadYaml } from 'js-yaml';

import { logger } from '../logger';

import { validateConfig, type ConfigSchemaError, type ParsedMantiorConfig } from './schema';

/**
 * One watch event payload. Carries the path, the parsed config (when the
 * reload was successful), and any structured errors (when it was not).
 */
export interface ConfigWatchEvent {
  path: string;
  config: ParsedMantiorConfig | null;
  errors: ConfigSchemaError[];
  /** True when this event represents a successful reload. */
  applied: boolean;
}

/**
 * Why the watcher stopped: explicit `.stop()`, the underlying emitter
 * errored out, or the watched file was deleted.
 */
export type ConfigWatcherStopReason = 'stopped' | 'file_missing' | 'error';

export interface ConfigWatcherOptions {
  /** Path to the config file. Defaults to `MANTIOR_CONFIG` or `mantior.yaml`. */
  path?: string;
  /** Poll interval in milliseconds. */
  intervalMs?: number;
}

/**
 * A config watcher: poll a config file for changes, validate on every reload,
 * keep the last good config, and emit one event per change.
 *
 * Events:
 * - `'reload'` - the file changed and parsed successfully. `applied: true`,
 *   `errors: []`, `config` is the new document.
 * - `'invalid'` - the file changed but did not parse. `applied: false`,
 *   `config: null` (the previous good config is still in use), `errors`
 *   carries the structured Zod issues.
 * - `'stopped'` - the watcher stopped; see `stopReason` for why.
 */
export class ConfigWatcher extends EventEmitter {
  private readonly path: string;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private lastMtimeMs: number | null = null;
  private current: ParsedMantiorConfig | null = null;
  private _stopReason: ConfigWatcherStopReason | null = null;

  constructor(options: ConfigWatcherOptions = {}) {
    super();
    this.path = resolve(
      process.cwd(),
      options.path ?? process.env.MANTIOR_CONFIG ?? 'mantior.yaml',
    );
    this.intervalMs = options.intervalMs ?? 1000;
  }

  /** The most recent successfully parsed config. */
  get currentConfig(): ParsedMantiorConfig | null {
    return this.current;
  }

  /** Why the watcher stopped, or null when it is still running. */
  get stopReason(): ConfigWatcherStopReason | null {
    return this._stopReason;
  }

  /**
   * Start polling. The first read happens synchronously so callers can
   * read `currentConfig` immediately. After that the watcher polls on
   * `intervalMs` and emits a reload/invalid event on every change.
   */
  start(): void {
    // Initial read.
    this.poll();

    this.timer = setInterval(() => {
      try {
        this.poll();
      } catch (error) {
        this._stopReason = 'error';
        this.emit('stopped', { reason: 'error', error });
        this.stop();
      }
    }, this.intervalMs);
  }

  /** Stop polling. Safe to call multiple times. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this._stopReason === null) {
      this._stopReason = 'stopped';
      this.emit('stopped', { reason: 'stopped' });
    }
  }

  private poll(): void {
    if (!existsSync(this.path)) {
      if (this.lastMtimeMs !== null) {
        this.lastMtimeMs = null;
        logger.warn({ path: this.path }, 'Config file disappeared; stopping watcher');
      }
      if (this.timer !== null) {
        this._stopReason = 'file_missing';
        this.emit('stopped', { reason: 'file_missing' });
        this.stop();
      }
      return;
    }

    let mtimeMs: number;
    try {
      mtimeMs = statSync(this.path).mtimeMs;
    } catch {
      // Transient - skip this tick, try again on the next interval.
      return;
    }
    if (this.lastMtimeMs !== null && Math.floor(mtimeMs) === this.lastMtimeMs) {
      return;
    }
    this.lastMtimeMs = Math.floor(mtimeMs);

    const raw = readFileSync(this.path, 'utf8');
    let parsed: unknown;
    try {
      parsed = loadYaml(raw);
    } catch (error) {
      const event: ConfigWatchEvent = {
        path: this.path,
        config: null,
        errors: [
          {
            path: '(root)',
            message: error instanceof Error ? error.message : String(error),
          },
        ],
        applied: false,
      };
      this.emit('invalid', event);
      return;
    }

    const result = validateConfig(parsed);
    if (result.ok) {
      this.current = result.config;
      const event: ConfigWatchEvent = {
        path: this.path,
        config: result.config,
        errors: [],
        applied: true,
      };
      logger.info(
        { path: this.path, api: result.config.api.name, consumers: result.config.consumers.length },
        'Config reloaded',
      );
      this.emit('reload', event);
      return;
    }

    const event: ConfigWatchEvent = {
      path: this.path,
      config: null,
      errors: result.errors,
      applied: false,
    };
    logger.warn(
      { path: this.path, errors: result.errors },
      'Config reload failed validation; keeping previous config',
    );
    this.emit('invalid', event);
  }
}
