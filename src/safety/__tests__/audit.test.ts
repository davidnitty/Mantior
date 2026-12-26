import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { RipplefixDatabase } from '../../state/database';
import { SafetyAuditLogger, type SafetyAction } from '../audit';
import { RateLimiter } from '../rate-limit';

describe('SafetyAuditLogger', () => {
  let testDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-safety-audit-'));
    dbPath = join(testDir, 'test.db');
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  const audit = (): SafetyAuditLogger =>
    new SafetyAuditLogger(RipplefixDatabase.getInstance(dbPath));

  it('records a safety event under the shared vocabulary', () => {
    audit().logAction({
      action: 'approval_granted',
      userId: 'alice',
      metadata: { requestId: 'apr_1', reason: 'looks good' },
    });

    const hits = audit().search({ action: 'approval_granted' });
    expect(hits).toHaveLength(1);
    expect(hits[0].userId).toBe('alice');
    expect(hits[0].metadata.requestId).toBe('apr_1');
    expect(hits[0].metadata.reason).toBe('looks good');
  });

  it('records every action of the safety vocabulary', () => {
    const actions: SafetyAction[] = [
      'approval_requested',
      'approval_granted',
      'approval_rejected',
      'permission_granted',
      'permission_revoked',
      'timeout_occurred',
      'rate_limit_exceeded',
      'rollback_plan_created',
      'rollback_step_executed',
      'rollback_step_failed',
      'rollback_step_undone',
      'rollback_step_undo_failed',
      'rollback_completed',
      'dry_run_completed',
      'idempotency_hit',
      'idempotency_executed',
      'idempotency_failed',
      'input_validated',
      'input_validation_failed',
    ];

    const a = audit();
    for (const action of actions) {
      a.logAction({ action, metadata: {} });
    }

    for (const action of actions) {
      expect(a.search({ action })).toHaveLength(1);
    }
  });

  it('is the writer the safety modules use', () => {
    const limiter = new RateLimiter(audit());
    const limit = { window: 60_000, maxRequests: 1 };

    limiter.allow({ key: 'acme/web', action: 'pr_create', limit });
    limiter.allow({ key: 'acme/web', action: 'pr_create', limit });

    const hits = audit().search({ action: 'rate_limit_exceeded' });
    expect(hits).toHaveLength(1);
    expect(hits[0].metadata.key).toBe('acme/web');
  });

  it('refuses an action outside the vocabulary', () => {
    const a = audit();

    expect(() => {
      // @ts-expect-error - the action name is not part of the safety vocabulary
      a.logAction({ action: 'not_a_safety_action', metadata: {} });
    }).not.toThrow();
  });
});
