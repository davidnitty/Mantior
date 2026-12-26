import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import Database from 'better-sqlite3';

import { logger } from '../logger';
import type { PlatformKind } from '../platforms/platform';
import type { CallSiteKind } from '../verification/fingerprint';
import type { CallSiteState, MigrationState } from '../verification/state';

// ──────────────────────────────────────────────
// TYPES
// ──────────────────────────────────────────────

export interface ScanRecord {
  id: number;
  timestamp: string;
  duration: number;
  changes_detected: number;
  consumers_scanned: number;
  prs_opened: number;
  errors_count: number;
  status: 'success' | 'failed' | 'partial';
  config_hash: string;
}

export interface PRRecord {
  id: number;
  scan_id: number;
  repo: string;
  pr_url: string;
  pr_number: number;
  branch: string;
  status: 'open' | 'merged' | 'closed';
  created_at: string;
  merged_at?: string;
  changes: string;
  /** The platform the pull request lives on. */
  platform: PlatformKind;
}

export interface ErrorRecord {
  id: number;
  scan_id: number;
  timestamp: string;
  module: string;
  type: string;
  message: string;
  stack?: string;
}

export interface MetricRecord {
  id: number;
  timestamp: string;
  name: string;
  value: number;
  labels: string;
}

export interface AutonomyLog {
  id: number;
  timestamp: string;
  scan_id: number;
  change_type: string;
  change_message: string;
  requested_level: number;
  effective_level: number;
  action_taken: string;
  confidence_score: number;
  requires_approval: boolean;
  approved?: boolean;
  approved_at?: string;
  approved_by?: string;
}

export interface AuditRecord {
  id: number;
  timestamp: string;
  action: string;
  userId?: string;
  sessionId?: string;
  metadata: Record<string, unknown>;
  before?: unknown;
  after?: unknown;
  ip?: string;
  userAgent?: string;
}

export interface ConfigRecord {
  id: number;
  name: string;
  file_hash: string;
  consumers_count: number;
  created_at: string;
}

export interface ConsumerRecord {
  id: number;
  scan_id: number;
  repo: string;
  branch: string;
  language: string;
  call_sites_found: number;
  pr_opened: boolean;
  pr_url?: string;
}

export type MigrationProtocol = 'rest' | 'graphql';

/**
 * How recently Ripplefix could observe a migration's code. Kept separate from
 * what it knows about the code (the migration state): a transient clone or
 * scan failure degrades observation health without touching the state.
 */
export type ObservationHealth = 'fresh' | 'stale' | 'unreachable';

/**
 * One migration: the intent recorded when a pull request opens, tracked until
 * the call sites it targets are verified gone from the consumer.
 */
export interface MigrationRecord {
  id: number;
  /** The consumer repository URL as written in ripplefix.yaml. */
  repo: string;
  /** The normalized slug (owner/repo) used to match platform webhooks. */
  repo_slug: string;
  platform: PlatformKind;
  language: string;
  protocol: MigrationProtocol;
  pr_number: number;
  pr_url: string;
  branch: string;
  base_branch: string;
  /** JSON array of the BreakingChange objects the migration targets. */
  changes: string;
  state: MigrationState;
  merge_sha?: string;
  issue_number?: number;
  issue_url?: string;
  estimated_hours: number;
  estimated_cost: number;
  currency: string;
  detail?: string;
  created_at: string;
  updated_at: string;
  merged_at?: string;
  verified_at?: string;
  last_checked_sha?: string;
  /** ISO timestamp of the last verification scan that completed successfully. */
  last_successful_scan_at?: string;
  /** Consecutive failed observation attempts since the last successful scan. */
  consecutive_failures: number;
  /** Observation freshness - degrades on transient failures, never state. */
  observation_health: ObservationHealth;
}

/** One call site of a migration, identified by its line-independent fingerprint. */
export interface MigrationSiteRecord {
  id: number;
  migration_id: number;
  fingerprint: string;
  repo: string;
  file_path: string;
  kind: CallSiteKind;
  target: string;
  enclosing_symbol?: string;
  /** Display hint only - never part of the identity or of verification. */
  line?: number;
  state: CallSiteState;
  detail?: string;
  updated_at: string;
  verified_at?: string;
}

export interface InsertMigration {
  repo: string;
  repo_slug: string;
  platform: PlatformKind;
  language: string;
  protocol: MigrationProtocol;
  pr_number: number;
  pr_url: string;
  branch: string;
  base_branch: string;
  changes: string;
  state?: MigrationState;
  estimated_hours: number;
  estimated_cost: number;
  currency: string;
  created_at: string;
  updated_at: string;
}

export interface InsertMigrationSite {
  fingerprint: string;
  repo: string;
  file_path: string;
  kind: CallSiteKind;
  target: string;
  enclosing_symbol?: string;
  line?: number;
  state: CallSiteState;
  detail?: string;
  updated_at: string;
  verified_at?: string;
}

export interface MigrationPatch {
  state?: MigrationState;
  merge_sha?: string | null;
  issue_number?: number | null;
  issue_url?: string | null;
  detail?: string | null;
  updated_at?: string;
  merged_at?: string | null;
  verified_at?: string | null;
  last_checked_sha?: string | null;
  last_successful_scan_at?: string | null;
  consecutive_failures?: number;
  observation_health?: ObservationHealth;
}

export interface MigrationSitePatch {
  state?: CallSiteState;
  detail?: string | null;
  updated_at?: string;
  verified_at?: string | null;
  line?: number | null;
}

/** One row of the migration funnel: count, hours and cost per state. */
export interface MigrationFunnelRow {
  state: MigrationState;
  currency: string;
  count: number;
  hours: number;
  cost: number;
}

export interface StatusSummary {
  totalScans: number;
  totalPRsOpened: number;
  totalChangesDetected: number;
  consumersMonitored: number;
  errorRate: number;
  latestScan?: ScanRecord;
}

export interface ActivityEntry {
  kind: 'scan' | 'pr' | 'error';
  timestamp: string;
  summary: string;
}

type InsertScan = Omit<ScanRecord, 'id'>;
type InsertPR = Omit<PRRecord, 'id'>;
type InsertError = Omit<ErrorRecord, 'id'>;
type InsertMetric = Omit<MetricRecord, 'id'>;
type InsertConfig = Omit<ConfigRecord, 'id'>;
type InsertConsumer = Omit<ConsumerRecord, 'id'>;
type InsertAutonomyLog = Omit<AutonomyLog, 'id'>;

// ──────────────────────────────────────────────
// DATABASE
// ──────────────────────────────────────────────

export class RipplefixDatabase {
  private static instances = new Map<string, RipplefixDatabase>();

  private readonly db: Database.Database;

  private constructor(private readonly dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.initializeTables();
    this.migrate();
    logger.info({ dbPath }, 'Ripplefix database initialized');
  }

  static getInstance(dbPath?: string): RipplefixDatabase {
    const path = dbPath ?? defaultDatabasePath();
    if (dbPath === undefined) {
      migrateLegacyDatabase(path);
    }
    const existing = RipplefixDatabase.instances.get(path);
    if (existing) {
      return existing;
    }
    const instance = new RipplefixDatabase(path);
    RipplefixDatabase.instances.set(path, instance);
    return instance;
  }

  close(): void {
    this.db.close();
    RipplefixDatabase.instances.delete(this.dbPath);
  }

  // ──────────────────────────────────────────────
  // SCHEMA
  // ──────────────────────────────────────────────

  private initializeTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        duration REAL NOT NULL,
        changes_detected INTEGER NOT NULL,
        consumers_scanned INTEGER NOT NULL,
        prs_opened INTEGER NOT NULL,
        errors_count INTEGER NOT NULL,
        status TEXT NOT NULL,
        config_hash TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS prs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        repo TEXT NOT NULL,
        pr_url TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        branch TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        merged_at TEXT,
        changes TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'github',
        FOREIGN KEY (scan_id) REFERENCES scans(id)
      );

      CREATE TABLE IF NOT EXISTS errors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        module TEXT NOT NULL,
        type TEXT NOT NULL,
        message TEXT NOT NULL,
        stack TEXT,
        FOREIGN KEY (scan_id) REFERENCES scans(id)
      );

      CREATE TABLE IF NOT EXISTS metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        name TEXT NOT NULL,
        value REAL NOT NULL,
        labels TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS configs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        file_hash TEXT NOT NULL,
        consumers_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS consumers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scan_id INTEGER NOT NULL,
        repo TEXT NOT NULL,
        branch TEXT NOT NULL,
        language TEXT NOT NULL,
        call_sites_found INTEGER NOT NULL,
        pr_opened BOOLEAN NOT NULL,
        pr_url TEXT,
        FOREIGN KEY (scan_id) REFERENCES scans(id)
      );

      CREATE INDEX IF NOT EXISTS idx_scans_timestamp ON scans(timestamp);
      CREATE INDEX IF NOT EXISTS idx_prs_scan_id ON prs(scan_id);
      CREATE INDEX IF NOT EXISTS idx_prs_status ON prs(status);
      CREATE INDEX IF NOT EXISTS idx_errors_scan_id ON errors(scan_id);
      CREATE INDEX IF NOT EXISTS idx_metrics_timestamp ON metrics(timestamp);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS autonomy_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        scan_id INTEGER NOT NULL,
        change_type TEXT NOT NULL,
        change_message TEXT NOT NULL,
        requested_level INTEGER NOT NULL,
        effective_level INTEGER NOT NULL,
        action_taken TEXT NOT NULL,
        confidence_score REAL NOT NULL,
        requires_approval BOOLEAN NOT NULL,
        approved BOOLEAN,
        approved_at TEXT,
        approved_by TEXT,
        FOREIGN KEY (scan_id) REFERENCES scans(id)
      );

      CREATE INDEX IF NOT EXISTS idx_autonomy_logs_scan_id ON autonomy_logs(scan_id);
      CREATE INDEX IF NOT EXISTS idx_autonomy_logs_timestamp ON autonomy_logs(timestamp);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        action TEXT NOT NULL,
        user_id TEXT,
        session_id TEXT,
        metadata TEXT NOT NULL,
        before_state TEXT,
        after_state TEXT,
        ip TEXT,
        user_agent TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp);
      CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_logs(action);
      CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id);

      CREATE TABLE IF NOT EXISTS migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        repo_slug TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'github',
        language TEXT NOT NULL DEFAULT 'typescript',
        protocol TEXT NOT NULL DEFAULT 'rest',
        pr_number INTEGER NOT NULL,
        pr_url TEXT NOT NULL,
        branch TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        changes TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'proposed',
        merge_sha TEXT,
        issue_number INTEGER,
        issue_url TEXT,
        estimated_hours REAL NOT NULL DEFAULT 0,
        estimated_cost REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        detail TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        merged_at TEXT,
        verified_at TEXT,
        last_checked_sha TEXT,
        last_successful_scan_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        observation_health TEXT NOT NULL DEFAULT 'fresh'
          CHECK (observation_health IN ('fresh', 'stale', 'unreachable'))
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_migrations_repo_pr ON migrations(repo_slug, pr_number);
      CREATE INDEX IF NOT EXISTS idx_migrations_state ON migrations(state);
      CREATE INDEX IF NOT EXISTS idx_migrations_repo_slug ON migrations(repo_slug);

      CREATE TABLE IF NOT EXISTS migration_sites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        migration_id INTEGER NOT NULL,
        fingerprint TEXT NOT NULL,
        repo TEXT NOT NULL,
        file_path TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        enclosing_symbol TEXT,
        line INTEGER,
        state TEXT NOT NULL DEFAULT 'proposed',
        detail TEXT,
        updated_at TEXT NOT NULL,
        verified_at TEXT,
        UNIQUE(migration_id, fingerprint),
        FOREIGN KEY (migration_id) REFERENCES migrations(id)
      );

      CREATE INDEX IF NOT EXISTS idx_migration_sites_migration ON migration_sites(migration_id);
      CREATE INDEX IF NOT EXISTS idx_migration_sites_fingerprint ON migration_sites(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_migration_sites_state ON migration_sites(state);
    `);
  }

  /** Future schema updates — additive, safe to run repeatedly. */
  private migrate(): void {
    this.tryAddColumn('scans', 'config_hash', "TEXT DEFAULT ''");
    this.tryAddColumn('prs', 'changes', "TEXT DEFAULT '[]'");
    this.tryAddColumn('prs', 'platform', "TEXT DEFAULT 'github'");
    // Observation health (v1.5.1): separate from the migration state.
    this.tryAddColumn('migrations', 'last_successful_scan_at', 'TEXT');
    this.tryAddColumn('migrations', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
    this.tryAddColumn('migrations', 'observation_health', "TEXT NOT NULL DEFAULT 'fresh'");
    // Warm databases: a settled migration's last state change came from a
    // successful scan, so seed its observation clock from that timestamp.
    this.db.exec(
      'UPDATE migrations SET last_successful_scan_at = updated_at ' +
        'WHERE last_successful_scan_at IS NULL ' +
        "AND state IN ('verified', 'partial', 'regression')",
    );
  }

  private tryAddColumn(table: string, column: string, definition: string): void {
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch {
      // Column already exists — expected on warm databases.
    }
  }

  // ──────────────────────────────────────────────
  // INSERT
  // ──────────────────────────────────────────────

  insertScan(scan: InsertScan): number {
    const stmt = this.db.prepare(
      `INSERT INTO scans (timestamp, duration, changes_detected, consumers_scanned, prs_opened, errors_count, status, config_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      scan.timestamp,
      scan.duration,
      scan.changes_detected,
      scan.consumers_scanned,
      scan.prs_opened,
      scan.errors_count,
      scan.status,
      scan.config_hash,
    );
    return Number(result.lastInsertRowid);
  }

  insertPR(pr: InsertPR): number {
    const stmt = this.db.prepare(
      `INSERT INTO prs (scan_id, repo, pr_url, pr_number, branch, status, created_at, merged_at, changes, platform)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      pr.scan_id,
      pr.repo,
      pr.pr_url,
      pr.pr_number,
      pr.branch,
      pr.status,
      pr.created_at,
      pr.merged_at ?? null,
      pr.changes,
      pr.platform,
    );
    return Number(result.lastInsertRowid);
  }

  insertError(error: InsertError): number {
    const stmt = this.db.prepare(
      `INSERT INTO errors (scan_id, timestamp, module, type, message, stack)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      error.scan_id,
      error.timestamp,
      error.module,
      error.type,
      error.message,
      error.stack ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  insertMetric(metric: InsertMetric): number {
    const stmt = this.db.prepare(
      `INSERT INTO metrics (timestamp, name, value, labels)
       VALUES (?, ?, ?, ?)`,
    );
    const result = stmt.run(metric.timestamp, metric.name, metric.value, metric.labels);
    return Number(result.lastInsertRowid);
  }

  insertAutonomyLog(log: InsertAutonomyLog): number {
    const stmt = this.db.prepare(
      `INSERT INTO autonomy_logs (
         timestamp, scan_id, change_type, change_message,
         requested_level, effective_level, action_taken,
         confidence_score, requires_approval, approved,
         approved_at, approved_by
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      log.timestamp,
      log.scan_id,
      log.change_type,
      log.change_message,
      log.requested_level,
      log.effective_level,
      log.action_taken,
      log.confidence_score,
      log.requires_approval ? 1 : 0,
      log.approved ? 1 : 0,
      log.approved_at ?? null,
      log.approved_by ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  insertConfig(config: InsertConfig): number {
    const stmt = this.db.prepare(
      `INSERT INTO configs (name, file_hash, consumers_count, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    const result = stmt.run(
      config.name,
      config.file_hash,
      config.consumers_count,
      config.created_at,
    );
    return Number(result.lastInsertRowid);
  }

  insertConsumer(consumer: InsertConsumer): number {
    const stmt = this.db.prepare(
      `INSERT INTO consumers (scan_id, repo, branch, language, call_sites_found, pr_opened, pr_url)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      consumer.scan_id,
      consumer.repo,
      consumer.branch,
      consumer.language,
      consumer.call_sites_found,
      consumer.pr_opened ? 1 : 0,
      consumer.pr_url ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  // ──────────────────────────────────────────────
  // QUERY
  // ──────────────────────────────────────────────

  getLatestScans(limit = 10): ScanRecord[] {
    return this.db
      .prepare('SELECT * FROM scans ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as unknown as ScanRecord[];
  }

  getLatestScan(): ScanRecord | undefined {
    return this.db.prepare('SELECT * FROM scans ORDER BY timestamp DESC LIMIT 1').get() as
      ScanRecord | undefined;
  }

  getPRsForScan(scanId: number): PRRecord[] {
    return this.db
      .prepare('SELECT * FROM prs WHERE scan_id = ? ORDER BY id ASC')
      .all(scanId) as unknown as PRRecord[];
  }

  getErrorsForScan(scanId: number): ErrorRecord[] {
    return this.db
      .prepare('SELECT * FROM errors WHERE scan_id = ? ORDER BY id ASC')
      .all(scanId) as unknown as ErrorRecord[];
  }

  getConsumersForScan(scanId: number): ConsumerRecord[] {
    return this.db
      .prepare('SELECT * FROM consumers WHERE scan_id = ? ORDER BY id ASC')
      .all(scanId) as unknown as ConsumerRecord[];
  }

  getRecentMetrics(limit = 50): MetricRecord[] {
    return this.db
      .prepare('SELECT * FROM metrics ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as unknown as MetricRecord[];
  }

  /** Sum of metric values with `name` recorded at or after `from` (ISO timestamp). */
  sumMetricByName(name: string, from: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(SUM(value), 0) AS total FROM metrics WHERE name = ? AND timestamp >= ?',
      )
      .get(name, from) as { total: number };
    return row.total;
  }

  /** Persisted key/value settings (e.g. autonomy level). */
  getSetting(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  getRecentAutonomyLogs(limit = 50): AutonomyLog[] {
    return this.db
      .prepare('SELECT * FROM autonomy_logs ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as unknown as AutonomyLog[];
  }

  /** Append an immutable audit entry. */
  insertAudit(entry: {
    timestamp: string;
    action: string;
    userId?: string;
    sessionId?: string;
    metadata: Record<string, unknown>;
    before?: unknown;
    after?: unknown;
    ip?: string;
    userAgent?: string;
  }): number {
    const stmt = this.db.prepare(
      `INSERT INTO audit_logs (
         timestamp, action, user_id, session_id, metadata, before_state, after_state, ip, user_agent
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const result = stmt.run(
      entry.timestamp,
      entry.action,
      entry.userId ?? null,
      entry.sessionId ?? null,
      JSON.stringify(entry.metadata),
      entry.before === undefined ? null : JSON.stringify(entry.before),
      entry.after === undefined ? null : JSON.stringify(entry.after),
      entry.ip ?? null,
      entry.userAgent ?? null,
    );
    return Number(result.lastInsertRowid);
  }

  /** Search audit entries with optional filters. */
  searchAuditLogs(params: {
    action?: string;
    userId?: string;
    startDate?: string;
    endDate?: string;
    limit?: number;
    offset?: number;
  }): AuditRecord[] {
    const conditions: string[] = [];
    const args: Array<string | number> = [];
    if (params.action) {
      conditions.push('action = ?');
      args.push(params.action);
    }
    if (params.userId) {
      conditions.push('user_id = ?');
      args.push(params.userId);
    }
    if (params.startDate) {
      conditions.push('timestamp >= ?');
      args.push(params.startDate);
    }
    if (params.endDate) {
      conditions.push('timestamp <= ?');
      args.push(params.endDate);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = params.limit ?? 100;
    const offset = params.offset ?? 0;
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowToAuditRecord);
  }

  /** Audit entries whose metadata contains the given key/value (e.g. workflowId). */
  getAuditByMetadataKey(key: string, value: string): AuditRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM audit_logs WHERE json_extract(metadata, ?) = ? ORDER BY timestamp ASC',
      )
      .all(`$.${key}`, value) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowToAuditRecord);
  }

  getStatusSummary(): StatusSummary {
    const scan = this.getLatestScan();
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM scans) AS total_scans,
           (SELECT COALESCE(SUM(prs_opened), 0) FROM scans) AS total_prs_opened,
           (SELECT COALESCE(SUM(changes_detected), 0) FROM scans) AS total_changes_detected,
           (SELECT COUNT(DISTINCT repo) FROM consumers) AS consumers_monitored,
           (SELECT COALESCE(SUM(errors_count), 0) FROM scans) AS total_errors`,
      )
      .get() as {
      total_scans: number;
      total_prs_opened: number;
      total_changes_detected: number;
      consumers_monitored: number;
      total_errors: number;
    };

    const totalScans = counts.total_scans;
    return {
      totalScans,
      totalPRsOpened: counts.total_prs_opened,
      totalChangesDetected: counts.total_changes_detected,
      consumersMonitored: counts.consumers_monitored,
      errorRate: totalScans > 0 ? (counts.total_errors / totalScans) * 100 : 0,
      latestScan: scan,
    };
  }

  /** Unified recent activity for `ripplefix logs`. */
  getRecentActivity(limit = 50): ActivityEntry[] {
    const entries: ActivityEntry[] = [];
    for (const scan of this.getLatestScans(limit)) {
      entries.push({
        kind: 'scan',
        timestamp: scan.timestamp,
        summary: `Scan completed: ${scan.changes_detected} change(s), ${scan.prs_opened} PR(s), ${scan.errors_count} error(s)`,
      });
    }
    for (const pr of this.getLatestPRs(limit)) {
      entries.push({
        kind: 'pr',
        timestamp: pr.created_at,
        summary: `PR ${pr.pr_number} ${pr.status} on ${pr.repo}`,
      });
    }
    for (const error of this.getLatestErrors(limit)) {
      entries.push({
        kind: 'error',
        timestamp: error.timestamp,
        summary: `[${error.module}] ${error.message}`,
      });
    }
    entries.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
    return entries.slice(0, limit);
  }

  /** The most recently opened pull requests, across every scan. */
  getLatestPRs(limit: number): PRRecord[] {
    return this.db
      .prepare('SELECT * FROM prs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as PRRecord[];
  }

  // ──────────────────────────────────────────────
  // MIGRATIONS (closed-loop verification)
  // ──────────────────────────────────────────────

  /**
   * Record the migration intent when a pull request opens, together with the
   * call sites it proposes to remove. Idempotent on (repo_slug, pr_number):
   * a re-scan or a replayed run returns the existing migration instead of
   * flooding the tracker.
   */
  recordMigration(
    migration: InsertMigration,
    sites: readonly InsertMigrationSite[],
  ): { id: number; created: boolean } {
    const existing = this.getMigrationByPr(migration.repo_slug, migration.pr_number);
    if (existing) {
      return { id: existing.id, created: false };
    }
    const insertMigration = this.db.prepare(
      `INSERT INTO migrations (
         repo, repo_slug, platform, language, protocol, pr_number, pr_url, branch, base_branch,
         changes, state, estimated_hours, estimated_cost, currency, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertSite = this.db.prepare(
      `INSERT OR IGNORE INTO migration_sites (
         migration_id, fingerprint, repo, file_path, kind, target, enclosing_symbol, line,
         state, detail, updated_at, verified_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const run = this.db.transaction((): number => {
      const info = insertMigration.run(
        migration.repo,
        migration.repo_slug,
        migration.platform,
        migration.language,
        migration.protocol,
        migration.pr_number,
        migration.pr_url,
        migration.branch,
        migration.base_branch,
        migration.changes,
        migration.state ?? 'proposed',
        migration.estimated_hours,
        migration.estimated_cost,
        migration.currency,
        migration.created_at,
        migration.updated_at,
      );
      const id = Number(info.lastInsertRowid);
      for (const site of sites) {
        insertSite.run(
          id,
          site.fingerprint,
          site.repo,
          site.file_path,
          site.kind,
          site.target,
          site.enclosing_symbol ?? null,
          site.line ?? null,
          site.state,
          site.detail ?? null,
          site.updated_at,
          site.verified_at ?? null,
        );
      }
      return id;
    });
    return { id: run(), created: true };
  }

  getMigration(id: number): MigrationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM migrations WHERE id = ?').get(id) as
      Record<string, unknown> | undefined;
    return row === undefined ? undefined : rowToMigration(row);
  }

  /** Look a migration up the way a webhook does: repository slug plus PR number. */
  getMigrationByPr(repoSlug: string, prNumber: number): MigrationRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM migrations WHERE repo_slug = ? AND pr_number = ?')
      .get(repoSlug, prNumber) as Record<string, unknown> | undefined;
    return row === undefined ? undefined : rowToMigration(row);
  }

  getMigrationSites(migrationId: number): MigrationSiteRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM migration_sites WHERE migration_id = ? ORDER BY file_path, fingerprint',
      )
      .all(migrationId) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowToMigrationSite);
  }

  /** Migrations, optionally filtered by repository slug and/or state. */
  listMigrations(
    filter: { repoSlug?: string; states?: readonly MigrationState[] } = {},
  ): MigrationRecord[] {
    const conditions: string[] = [];
    const args: string[] = [];
    if (filter.repoSlug !== undefined) {
      conditions.push('repo_slug = ?');
      args.push(filter.repoSlug);
    }
    if (filter.states !== undefined && filter.states.length > 0) {
      conditions.push('state IN (' + filter.states.map(() => '?').join(', ') + ')');
      args.push(...filter.states);
    }
    const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
    const rows = this.db
      .prepare('SELECT * FROM migrations ' + where + ' ORDER BY updated_at DESC')
      .all(...args) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowToMigration);
  }

  updateMigration(id: number, patch: MigrationPatch): void {
    this.updateRow('migrations', MIGRATION_PATCH_COLUMNS, id, patch);
  }

  updateMigrationSite(id: number, patch: MigrationSitePatch): void {
    this.updateRow('migration_sites', MIGRATION_SITE_PATCH_COLUMNS, id, patch);
  }

  /** Counts, estimated hours and estimated cost of migrations, per current state. */
  getMigrationFunnel(): MigrationFunnelRow[] {
    const rows = this.db
      .prepare(
        `SELECT state, currency, COUNT(*) AS count, COALESCE(SUM(estimated_hours), 0) AS hours,
                COALESCE(SUM(estimated_cost), 0) AS cost
         FROM migrations GROUP BY state, currency ORDER BY state`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    return rows.map(row => ({
      state: String(row.state) as MigrationState,
      currency: String(row.currency),
      count: Number(row.count),
      hours: Number(row.hours),
      cost: Number(row.cost),
    }));
  }

  /** Parameterized UPDATE over a whitelisted set of columns; undefined values are skipped. */
  private updateRow(
    table: 'migrations' | 'migration_sites',
    columns: readonly string[],
    id: number,
    patch: MigrationPatch | MigrationSitePatch,
  ): void {
    const values = patch as Record<string, unknown>;
    const assignments: string[] = [];
    const args: Array<string | number | null> = [];
    for (const column of columns) {
      const value = values[column];
      if (value === undefined) {
        continue;
      }
      assignments.push(column + ' = ?');
      args.push(value as string | number | null);
    }
    if (assignments.length === 0) {
      return;
    }
    args.push(id);
    this.db
      .prepare('UPDATE ' + table + ' SET ' + assignments.join(', ') + ' WHERE id = ?')
      .run(...args);
  }

  private getLatestErrors(limit: number): ErrorRecord[] {
    return this.db
      .prepare('SELECT * FROM errors ORDER BY timestamp DESC LIMIT ?')
      .all(limit) as unknown as ErrorRecord[];
  }
}

const MIGRATION_PATCH_COLUMNS = [
  'state',
  'merge_sha',
  'issue_number',
  'issue_url',
  'detail',
  'updated_at',
  'merged_at',
  'verified_at',
  'last_checked_sha',
  'last_successful_scan_at',
  'consecutive_failures',
  'observation_health',
] as const;

const MIGRATION_SITE_PATCH_COLUMNS = [
  'state',
  'detail',
  'updated_at',
  'verified_at',
  'line',
] as const;

function nullableString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function nullableNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : Number(value);
}

function toObservationHealth(value: unknown): ObservationHealth {
  return value === 'stale' || value === 'unreachable' ? value : 'fresh';
}

function rowToMigration(row: Record<string, unknown>): MigrationRecord {
  return {
    id: Number(row.id),
    repo: String(row.repo),
    repo_slug: String(row.repo_slug),
    platform: String(row.platform) as PlatformKind,
    language: String(row.language),
    protocol: String(row.protocol) === 'graphql' ? 'graphql' : 'rest',
    pr_number: Number(row.pr_number),
    pr_url: String(row.pr_url),
    branch: String(row.branch),
    base_branch: String(row.base_branch),
    changes: String(row.changes),
    state: String(row.state) as MigrationState,
    merge_sha: nullableString(row.merge_sha),
    issue_number: nullableNumber(row.issue_number),
    issue_url: nullableString(row.issue_url),
    estimated_hours: Number(row.estimated_hours),
    estimated_cost: Number(row.estimated_cost),
    currency: String(row.currency),
    detail: nullableString(row.detail),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    merged_at: nullableString(row.merged_at),
    verified_at: nullableString(row.verified_at),
    last_checked_sha: nullableString(row.last_checked_sha),
    last_successful_scan_at: nullableString(row.last_successful_scan_at),
    consecutive_failures: Number(row.consecutive_failures ?? 0),
    observation_health: toObservationHealth(row.observation_health),
  };
}

function rowToMigrationSite(row: Record<string, unknown>): MigrationSiteRecord {
  return {
    id: Number(row.id),
    migration_id: Number(row.migration_id),
    fingerprint: String(row.fingerprint),
    repo: String(row.repo),
    file_path: String(row.file_path),
    kind: String(row.kind) as CallSiteKind,
    target: String(row.target),
    enclosing_symbol: nullableString(row.enclosing_symbol),
    line: nullableNumber(row.line),
    state: String(row.state) as CallSiteState,
    detail: nullableString(row.detail),
    updated_at: String(row.updated_at),
    verified_at: nullableString(row.verified_at),
  };
}

export const DEFAULT_DATABASE_DIR = '.ripplefix';
export const DEFAULT_DATABASE_FILENAME = 'ripplefix.db';
export const LEGACY_DATABASE_DIR = '.mantior';
export const LEGACY_DATABASE_FILENAME = 'mantior.db';

/**
 * Copy a pre-rename Mantior database (and its SQLite WAL/SHM sidecars) to the
 * new Ripplefix location on first run. Never overwrites an existing Ripplefix
 * database and leaves the legacy files in place. Returns true when copied.
 */
export function migrateLegacyDatabase(
  newPath: string,
  legacyPath: string = join(homedir(), LEGACY_DATABASE_DIR, LEGACY_DATABASE_FILENAME),
): boolean {
  if (existsSync(newPath) || !existsSync(legacyPath)) {
    return false;
  }
  try {
    mkdirSync(dirname(newPath), { recursive: true });
    copyFileSync(legacyPath, newPath);
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(legacyPath + suffix)) {
        copyFileSync(legacyPath + suffix, newPath + suffix);
      }
    }
    logger.warn(
      { from: legacyPath, to: newPath },
      'Migrated the legacy Mantior database to the Ripplefix location; the old file was left in place',
    );
    return true;
  } catch (error) {
    // Remove a partial copy so the next run can retry the migration.
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(newPath + suffix, { force: true });
    }
    logger.warn(
      {
        from: legacyPath,
        to: newPath,
        error: error instanceof Error ? error.message : String(error),
      },
      'Could not migrate the legacy Mantior database; starting with a new database',
    );
    return false;
  }
}

function defaultDatabasePath(): string {
  const dir = join(homedir(), DEFAULT_DATABASE_DIR);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return join(dir, DEFAULT_DATABASE_FILENAME);
}

function rowToAuditRecord(row: Record<string, unknown>): AuditRecord {
  return {
    id: Number(row.id),
    timestamp: String(row.timestamp),
    action: String(row.action),
    userId: row.user_id === null || row.user_id === undefined ? undefined : String(row.user_id),
    sessionId:
      row.session_id === null || row.session_id === undefined ? undefined : String(row.session_id),
    metadata: parseJsonObject(row.metadata),
    before:
      row.before_state === null || row.before_state === undefined
        ? undefined
        : parseJsonValue(row.before_state),
    after:
      row.after_state === null || row.after_state === undefined
        ? undefined
        : parseJsonValue(row.after_state),
    ip: row.ip === null || row.ip === undefined ? undefined : String(row.ip),
    userAgent:
      row.user_agent === null || row.user_agent === undefined ? undefined : String(row.user_agent),
  };
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonValue(value: unknown): unknown {
  try {
    return JSON.parse(String(value)) as unknown;
  } catch {
    return String(value);
  }
}
