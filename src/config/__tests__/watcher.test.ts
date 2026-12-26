import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { ConfigWatcher } from '../watcher';

describe('ConfigWatcher', () => {
  let testDir: string;
  let configPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-config-watch-'));

    configPath = join(testDir, 'ripplefix.yaml');
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  const writeConfig = (text: string): void => {
    writeFileSync(configPath, text);
  };

  const valid = (name: string): string =>
    [
      'api:',
      `  name: "${name}"`,
      '  spec: "./v2.yaml"',
      '  reference_url: "https://api.example.com/v1.json"',
      'consumers:',
      '  - repo: "https://github.com/acme/web"',
    ].join('\n');

  it('reads the file synchronously on start()', () => {
    writeConfig(valid('Payment API'));

    const watcher = new ConfigWatcher({ path: configPath, intervalMs: 50 });
    watcher.start();
    try {
      expect(watcher.currentConfig?.api.name).toBe('Payment API');
      expect(watcher.stopReason).toBeNull();
    } finally {
      watcher.stop();
    }
  });

  it('emits reload on every successful change', async () => {
    writeConfig(valid('V1'));

    const watcher = new ConfigWatcher({ path: configPath, intervalMs: 25 });
    const events: string[] = [];

    watcher.on('reload', () => events.push('reload'));

    watcher.start();
    try {
      // Force mtime forward.
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
      writeConfig(valid('V2'));

      await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
      expect(events.length).toBeGreaterThan(0);
      expect(watcher.currentConfig?.api.name).toBe('V2');
    } finally {
      watcher.stop();
    }
  });

  it('emits invalid and keeps the previous config when validation fails', async () => {
    writeConfig(valid('V1'));

    const watcher = new ConfigWatcher({ path: configPath, intervalMs: 25 });
    const events: string[] = [];

    watcher.on('invalid', () => events.push('invalid'));

    watcher.start();
    try {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
      writeConfig('api: { name: "" }');
      await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
      expect(events.length).toBeGreaterThan(0);
      // The previous good config is still in use.
      expect(watcher.currentConfig?.api.name).toBe('V1');
    } finally {
      watcher.stop();
    }
  });

  it('stops cleanly when the file is deleted', async () => {
    writeConfig(valid('V1'));

    const watcher = new ConfigWatcher({ path: configPath, intervalMs: 25 });
    const events: Array<{ reason: string }> = [];

    watcher.on('stopped', (info: { reason: string }) => events.push(info));
    watcher.start();
    try {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
      rmSync(configPath);
      await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
      expect(events.length).toBeGreaterThan(0);
      expect(events[0]?.reason).toBe('file_missing');
    } finally {
      watcher.stop();
    }
  });

  it('stop() is idempotent and safe after the watcher already stopped', () => {
    writeConfig(valid('V1'));

    const watcher = new ConfigWatcher({ path: configPath, intervalMs: 50 });
    watcher.start();
    watcher.stop();

    expect(() => watcher.stop()).not.toThrow();
  });
});
