import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RipplefixDatabase, migrateLegacyDatabase } from '../database';

describe('legacy database migration', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-legacy-db-'));
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('copies a legacy database to the new path and keeps the old file', () => {
    const legacyPath = join(testDir, '.mantior', 'mantior.db');
    const newPath = join(testDir, '.ripplefix', 'ripplefix.db');
    mkdirSync(join(testDir, '.mantior'), { recursive: true });
    const legacy = RipplefixDatabase.getInstance(legacyPath);
    legacy.insertScan({
      timestamp: '2026-01-01T00:00:00.000Z',
      duration: 1,
      changes_detected: 1,
      consumers_scanned: 1,
      prs_opened: 0,
      errors_count: 0,
      status: 'success',
      config_hash: 'abcd1234',
    });
    legacy.close();

    expect(migrateLegacyDatabase(newPath, legacyPath)).toBe(true);
    expect(existsSync(newPath)).toBe(true);
    expect(existsSync(legacyPath)).toBe(true);

    const migrated = RipplefixDatabase.getInstance(newPath);
    expect(migrated.getLatestScan()?.changes_detected).toBe(1);
    migrated.close();
  });

  it('never overwrites an existing new database', () => {
    const legacyPath = join(testDir, 'legacy.db');
    const newPath = join(testDir, 'new.db');
    writeFileSync(legacyPath, 'legacy-bytes', 'utf8');
    writeFileSync(newPath, 'new-bytes', 'utf8');

    expect(migrateLegacyDatabase(newPath, legacyPath)).toBe(false);
    expect(existsSync(newPath)).toBe(true);
  });

  it('does nothing when there is no legacy database', () => {
    const newPath = join(testDir, 'new.db');
    expect(migrateLegacyDatabase(newPath, join(testDir, 'missing.db'))).toBe(false);
    expect(existsSync(newPath)).toBe(false);
  });
});
