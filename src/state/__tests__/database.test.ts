import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';

import { RipplefixDatabase } from '../database';

describe('RipplefixDatabase', () => {
  let testDir: string;
  let dbPath: string;

  beforeAll(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-db-'));
    dbPath = join(testDir, 'test.db');
  });

  afterAll(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('inserts and reads scan records', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const scanId = db.insertScan({
      timestamp: '2026-01-01T00:00:00.000Z',
      duration: 1.25,
      changes_detected: 3,
      consumers_scanned: 2,
      prs_opened: 1,
      errors_count: 0,
      status: 'success',
      config_hash: 'abcd1234',
    });

    const latest = db.getLatestScan();
    expect(latest).toBeDefined();
    expect(latest?.changes_detected).toBe(3);
    expect(latest?.status).toBe('success');

    db.insertConsumer({
      scan_id: scanId,
      repo: 'acme/web',
      branch: 'main',
      language: 'typescript',
      call_sites_found: 2,
      pr_opened: true,
      pr_url: 'https://github.com/acme/web/pull/1',
    });

    const consumers = db.getConsumersForScan(scanId);
    expect(consumers).toHaveLength(1);
    expect(consumers[0]?.repo).toBe('acme/web');
  });

  it('computes the status summary across runs', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    db.insertScan({
      timestamp: '2026-01-02T00:00:00.000Z',
      duration: 0.5,
      changes_detected: 1,
      consumers_scanned: 1,
      prs_opened: 2,
      errors_count: 1,
      status: 'partial',
      config_hash: 'efgh5678',
    });

    const summary = db.getStatusSummary();
    expect(summary.totalScans).toBeGreaterThanOrEqual(2);
    expect(summary.totalChangesDetected).toBeGreaterThanOrEqual(4);
    expect(summary.totalPRsOpened).toBeGreaterThanOrEqual(3);
  });

  it('returns recent activity merged across kinds', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const activity = db.getRecentActivity(10);
    expect(activity.length).toBeGreaterThan(0);
    expect(['scan', 'pr', 'error']).toContain(activity[0]?.kind);
  });

  it('stores and reads autonomy decisions', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const scanId = db.insertScan({
      timestamp: '2026-01-03T00:00:00.000Z',
      duration: 0.1,
      changes_detected: 1,
      consumers_scanned: 0,
      prs_opened: 0,
      errors_count: 0,
      status: 'success',
      config_hash: 'abcd',
    });
    db.insertAutonomyLog({
      timestamp: '2026-01-03T00:00:00.100Z',
      scan_id: scanId,
      change_type: 'property_renamed',
      change_message: 'amount → amount_cents',
      requested_level: 4,
      effective_level: 4,
      action_taken: 'pr_with_approval',
      confidence_score: 90,
      requires_approval: true,
    });

    const logs = db.getRecentAutonomyLogs(10);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.action_taken).toBe('pr_with_approval');
  });

  it('persists key/value settings', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    expect(db.getSetting('autonomy_level')).toBeUndefined();

    db.setSetting('autonomy_level', '5');
    expect(db.getSetting('autonomy_level')).toBe('5');

    db.setSetting('autonomy_level', '2');
    expect(db.getSetting('autonomy_level')).toBe('2');
  });

  it('records a migration once per pull request with its call-site fingerprints', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const migration = {
      repo: 'https://github.com/acme/store',
      repo_slug: 'acme/store',
      platform: 'github' as const,
      language: 'typescript',
      protocol: 'rest' as const,
      pr_number: 12,
      pr_url: 'https://github.com/acme/store/pull/12',
      branch: 'ripplefix/fix',
      base_branch: 'main',
      changes: '[]',
      estimated_hours: 4,
      estimated_cost: 400,
      currency: 'USD',
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };
    const first = db.recordMigration(migration, [
      {
        fingerprint: 'fp-a',
        repo: 'acme/store',
        file_path: 'src/a.ts',
        kind: 'http_call',
        target: '/v1/customers',
        enclosing_symbol: 'listCustomers',
        line: 10,
        state: 'proposed',
        updated_at: '2026-03-01T00:00:00.000Z',
      },
      {
        fingerprint: 'fp-b',
        repo: 'acme/store',
        file_path: 'src/b.ts',
        kind: 'http_call',
        target: '/v1/customers',
        state: 'detected',
        updated_at: '2026-03-01T00:00:00.000Z',
      },
    ]);

    expect(first.created).toBe(true);
    const again = db.recordMigration(migration, []);
    expect(again).toEqual({ id: first.id, created: false });

    const stored = db.getMigrationByPr('acme/store', 12);
    expect(stored?.state).toBe('proposed');
    expect(stored?.merge_sha).toBeUndefined();

    const sites = db.getMigrationSites(first.id);
    expect(sites.map(site => [site.file_path, site.state])).toEqual([
      ['src/a.ts', 'proposed'],
      ['src/b.ts', 'detected'],
    ]);
    expect(sites[0]?.enclosing_symbol).toBe('listCustomers');
    expect(sites[1]?.line).toBeUndefined();

    db.updateMigrationSite(sites[0]?.id ?? 0, {
      state: 'verified',
      detail: null,
      verified_at: '2026-03-02T00:00:00.000Z',
      updated_at: '2026-03-02T00:00:00.000Z',
    });
    db.updateMigration(first.id, {
      state: 'partial',
      merge_sha: 'abc123',
      detail: '1 of 1 still present',
      merged_at: '2026-03-02T00:00:00.000Z',
      updated_at: '2026-03-02T00:00:00.000Z',
    });

    const updatedSite = db.getMigrationSites(first.id).find(site => site.fingerprint === 'fp-a');
    expect(updatedSite?.state).toBe('verified');
    expect(updatedSite?.verified_at).toBe('2026-03-02T00:00:00.000Z');
    expect(updatedSite?.detail).toBeUndefined();

    const updated = db.getMigration(first.id);
    expect(updated?.state).toBe('partial');
    expect(updated?.merge_sha).toBe('abc123');
    expect(updated?.merged_at).toBe('2026-03-02T00:00:00.000Z');

    expect(db.listMigrations({ repoSlug: 'acme/store', states: ['partial'] })).toHaveLength(1);
    expect(db.listMigrations({ repoSlug: 'acme/store', states: ['verified'] })).toHaveLength(0);
    expect(db.listMigrations({ repoSlug: 'acme/other' })).toHaveLength(0);
  });

  it('aggregates the migration funnel by state and currency', () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const base = {
      repo: 'https://github.com/acme/funnel',
      repo_slug: 'acme/funnel',
      platform: 'github' as const,
      language: 'typescript',
      protocol: 'rest' as const,
      branch: 'ripplefix/fix',
      base_branch: 'main',
      changes: '[]',
      currency: 'EUR',
      created_at: '2026-03-01T00:00:00.000Z',
      updated_at: '2026-03-01T00:00:00.000Z',
    };
    db.recordMigration(
      {
        ...base,
        pr_number: 1,
        pr_url: 'https://github.com/acme/funnel/pull/1',
        state: 'verified',
        estimated_hours: 4,
        estimated_cost: 400,
      },
      [],
    );
    db.recordMigration(
      {
        ...base,
        pr_number: 2,
        pr_url: 'https://github.com/acme/funnel/pull/2',
        state: 'verified',
        estimated_hours: 2,
        estimated_cost: 200,
      },
      [],
    );
    db.recordMigration(
      {
        ...base,
        pr_number: 3,
        pr_url: 'https://github.com/acme/funnel/pull/3',
        state: 'partial',
        estimated_hours: 4,
        estimated_cost: 400,
      },
      [],
    );

    const funnel = db.getMigrationFunnel().filter(row => row.currency === 'EUR');
    const verified = funnel.find(row => row.state === 'verified');
    const partial = funnel.find(row => row.state === 'partial');
    expect(verified).toEqual({ state: 'verified', currency: 'EUR', count: 2, hours: 6, cost: 600 });
    expect(partial).toEqual({ state: 'partial', currency: 'EUR', count: 1, hours: 4, cost: 400 });
  });

  it('upgrades a pre-1.5.1 database with observation health columns and backfills the clock', () => {
    const warmDir = mkdtempSync(join(tmpdir(), 'ripplefix-warm-'));
    const warmPath = join(warmDir, 'warm.db');
    try {
      const raw = new Database(warmPath);
      raw.exec(
        'CREATE TABLE migrations (' +
          'id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, repo_slug TEXT NOT NULL, ' +
          "platform TEXT NOT NULL DEFAULT 'github', language TEXT NOT NULL DEFAULT 'typescript', " +
          "protocol TEXT NOT NULL DEFAULT 'rest', pr_number INTEGER NOT NULL, " +
          'pr_url TEXT NOT NULL, branch TEXT NOT NULL, base_branch TEXT NOT NULL, ' +
          "changes TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'proposed', merge_sha TEXT, " +
          'issue_number INTEGER, issue_url TEXT, estimated_hours REAL NOT NULL DEFAULT 0, ' +
          'estimated_cost REAL NOT NULL DEFAULT 0, ' +
          "currency TEXT NOT NULL DEFAULT 'USD', detail TEXT, created_at TEXT NOT NULL, " +
          'updated_at TEXT NOT NULL, merged_at TEXT, verified_at TEXT, last_checked_sha TEXT)',
      );
      const insert = raw.prepare(
        'INSERT INTO migrations (repo, repo_slug, pr_number, pr_url, branch, base_branch, ' +
          'changes, state, created_at, updated_at, verified_at) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run(
        'https://github.com/acme/warm',
        'acme/warm',
        3,
        'https://github.com/acme/warm/pull/3',
        'ripplefix/fix',
        'main',
        '[]',
        'verified',
        '2026-12-01T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
        '2026-12-02T00:00:00.000Z',
      );
      insert.run(
        'https://github.com/acme/warm',
        'acme/warm',
        4,
        'https://github.com/acme/warm/pull/4',
        'ripplefix/fix',
        'main',
        '[]',
        'proposed',
        '2026-12-03T00:00:00.000Z',
        '2026-12-03T00:00:00.000Z',
        null,
      );
      raw.close();

      const warm = RipplefixDatabase.getInstance(warmPath);
      try {
        const verified = warm.getMigrationByPr('acme/warm', 3);
        expect(verified?.observation_health).toBe('fresh');
        expect(verified?.consecutive_failures).toBe(0);
        expect(verified?.last_successful_scan_at).toBe('2026-12-02T00:00:00.000Z');

        const proposed = warm.getMigrationByPr('acme/warm', 4);
        expect(proposed?.observation_health).toBe('fresh');
        expect(proposed?.consecutive_failures).toBe(0);
        expect(proposed?.last_successful_scan_at).toBeUndefined();

        warm.updateMigration(verified?.id ?? 0, {
          consecutive_failures: 2,
          observation_health: 'stale',
        });
        const updated = warm.getMigrationByPr('acme/warm', 3);
        expect(updated?.observation_health).toBe('stale');
        expect(updated?.consecutive_failures).toBe(2);
      } finally {
        warm.close();
      }
    } finally {
      rmSync(warmDir, { recursive: true, force: true });
    }
  });
});
