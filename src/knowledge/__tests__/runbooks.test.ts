import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { AuditLogger } from '../../audit/logger';
import { RipplefixDatabase } from '../../state/database';
import { RunbookRepository } from '../runbooks';

describe('RunbookRepository', () => {
  let testDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-runbooks-'));
    dbPath = join(testDir, 'test.db');
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  const audit = (): AuditLogger => new AuditLogger(RipplefixDatabase.getInstance(dbPath));

  it('returns the breaking-change runbook when triggered', () => {
    const repo = new RunbookRepository(audit());
    const runbook = repo.getRunbook('breaking_change_detected');
    expect(runbook).not.toBeNull();
    expect(runbook?.id).toBe('api-breaking-change');
  });

  it('returns the manual steps so they can be turned into a checklist', async () => {
    const repo = new RunbookRepository(audit());
    const runbook = repo.getRunbook('breaking_change_detected');
    expect(runbook).not.toBeNull();

    const result = await repo.executeRunbook(runbook!.id, { api: 'orders', changes: 3 });
    const manual = result.results.filter(step => step.manual).map(step => step.stepId);
    expect(manual).toContain('step1');
    expect(manual).toContain('step4');
  });

  it('records the runbook execution in the audit trail', async () => {
    const a = audit();
    const repo = new RunbookRepository(a);

    await repo.executeRunbook('api-breaking-change', { api: 'orders', changes: 1 });

    const hits = a.search({ action: 'runbook_started' });
    expect(hits).toHaveLength(1);
    expect(hits[0].metadata.runbookId).toBe('api-breaking-change');
  });
});
