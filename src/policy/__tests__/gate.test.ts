import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { AuditLogger } from '../../audit/logger';
import { AutonomyLevel, AutonomyManager } from '../../autonomy/levels';
import type { BreakingChange } from '../../diff/engine';
import type { ConfidenceScore } from '../../fixer/confidence';
import { ApprovalManager } from '../../safety/approvals';
import { RipplefixDatabase } from '../../state/database';
import { PolicyEngine } from '../engine';
import { PolicyGate, type GateContext, toPolicySeverity } from '../gate';

describe('PolicyGate', () => {
  let testDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-gate-'));
    dbPath = join(testDir, 'test.db');
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  const change = (overrides: Partial<BreakingChange> = {}): BreakingChange => ({
    type: 'property_renamed',
    severity: 'breaking',
    property: 'amount',
    newProperty: 'amount_cents',
    message: 'Property "amount" renamed to "amount_cents".',
    confidence: 90,
    ...overrides,
  });

  const confidence = (score: number): ConfidenceScore => ({ score, factors: [] });

  const context = (overrides: Partial<GateContext> = {}): GateContext => ({
    consumerRepo: 'acme/web',
    initiator: 'test',
    autonomyLevel: AutonomyLevel.EXECUTE_WITH_APPROVAL,
    affectedServices: ['web'],
    environment: 'development',
    ...overrides,
  });

  const buildGate = (level: AutonomyLevel): { gate: PolicyGate; policy: PolicyEngine } => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const audit = new AuditLogger(db);
    const policy = new PolicyEngine(audit, new AutonomyManager(level, db));
    const gate = new PolicyGate(policy, new AutonomyManager(level, db), new ApprovalManager(audit));
    return { gate, policy };
  };

  it('allows a confident rename to be fixed and PRed at level 4', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    const decision = gate.evaluate(change(), confidence(90), context());

    expect(decision.action).toBe('pr_with_approval');
    expect(decision.applyFix).toBe(true);
    expect(decision.openPR).toBe(true);
    expect(decision.requiresReview).toBe(true);
  });

  it('never fixes anything at level 1 (observe)', () => {
    const { gate } = buildGate(AutonomyLevel.OBSERVE);
    const decision = gate.evaluate(change(), confidence(95), context());

    expect(decision.action).toBe('monitor');
    expect(decision.applyFix).toBe(false);
    expect(decision.openPR).toBe(false);
  });

  it('never fixes anything at level 2 (recommend)', () => {
    const { gate } = buildGate(AutonomyLevel.RECOMMEND);
    const decision = gate.evaluate(change(), confidence(95), context());

    expect(decision.action).toBe('recommend');
    expect(decision.applyFix).toBe(false);
    expect(decision.openPR).toBe(false);
  });

  it('fixes in the clone but opens no PR at level 3 (simulate)', () => {
    const { gate } = buildGate(AutonomyLevel.SIMULATE);
    const decision = gate.evaluate(change(), confidence(95), context());

    expect(decision.action).toBe('simulate');
    expect(decision.applyFix).toBe(true);
    expect(decision.openPR).toBe(false);
  });

  it('auto-executes a highly confident change at level 5', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_AUTOMATIC);
    const decision = gate.evaluate(
      change(),
      confidence(95),
      context({ autonomyLevel: AutonomyLevel.EXECUTE_AUTOMATIC }),
    );

    expect(decision.action).toBe('auto_execute');
    expect(decision.openPR).toBe(true);
  });

  it('caps an automatic execution in production', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_AUTOMATIC);
    const decision = gate.evaluate(
      change(),
      confidence(95),
      context({ autonomyLevel: AutonomyLevel.EXECUTE_AUTOMATIC, environment: 'production' }),
    );

    // Production has no automation grant, so the strongest action left is
    // a pull request with a human behind it.
    expect(decision.action).toBe('pr_with_approval');
    expect(decision.openPR).toBe(true);
    expect(decision.requiresReview).toBe(true);
    expect(decision.level).toBe(AutonomyLevel.EXECUTE_WITH_APPROVAL);
  });

  it('leaves an automatic execution alone outside production', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_AUTOMATIC);
    const decision = gate.evaluate(
      change(),
      confidence(95),
      context({ autonomyLevel: AutonomyLevel.EXECUTE_AUTOMATIC }),
    );

    expect(decision.action).toBe('auto_execute');
    expect(decision.level).toBe(AutonomyLevel.EXECUTE_AUTOMATIC);
  });

  it('holds a low-confidence change back from the PR at level 4', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    const decision = gate.evaluate(change(), confidence(60), context());

    // 60% is below the level-4 threshold of 70%, so the change is downgraded
    // to simulate: it may still be fixed locally but it is not PRed.
    expect(decision.action).toBe('simulate');
    expect(decision.applyFix).toBe(true);
    expect(decision.openPR).toBe(false);
    expect(decision.requiresReview).toBe(true);
  });

  it('downgrades level 5 when confidence is below 90%', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_AUTOMATIC);
    const decision = gate.evaluate(
      change(),
      confidence(80),
      context({ autonomyLevel: AutonomyLevel.EXECUTE_AUTOMATIC }),
    );

    expect(decision.action).toBe('pr_with_approval');
    expect(decision.requiresReview).toBe(true);
  });

  it('refuses to automate a change type that can never be automated', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    const decision = gate.evaluate(
      change({ type: 'database_migration' as BreakingChange['type'] }),
      confidence(95),
      context(),
    );

    expect(decision.action).toBe('manual_required');
    expect(decision.applyFix).toBe(false);
    expect(decision.openPR).toBe(false);
    expect(decision.requiresReview).toBe(true);
  });

  it('refuses to automate a change a policy denies', () => {
    const { gate, policy } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    policy.addPolicy({
      id: 'block-all',
      name: 'Block everything',
      description: 'test policy',
      priority: 1000,
      rules: [
        {
          id: 'deny',
          condition: () => true,
          action: {
            type: 'deny',
            message: 'Blocked by policy',
            requiresReview: true,
            reason: 'denied',
          },
        },
      ],
    });

    const decision = gate.evaluate(change(), confidence(95), context());

    expect(decision.action).toBe('manual_required');
    expect(decision.applyFix).toBe(false);
    expect(decision.reason).toBe('Blocked by policy');
  });

  it('raises an approval request for a critical removal', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    const decision = gate.evaluate(
      change({ type: 'endpoint_removed', path: '/v1/charges' }),
      confidence(95),
      context(),
    );

    expect(decision.requiresReview).toBe(true);
    expect(decision.approvalRequestId).toBeDefined();
  });

  it('does not record approvals when they are disabled', () => {
    const { gate } = buildGate(AutonomyLevel.EXECUTE_WITH_APPROVAL);
    const decision = gate.evaluate(
      change({ type: 'endpoint_removed', path: '/v1/charges' }),
      confidence(95),
      context({ recordApprovals: false }),
    );

    expect(decision.approvalRequestId).toBeUndefined();
  });

  it('maps removals to critical severity and other changes to high', () => {
    expect(toPolicySeverity(change({ type: 'schema_removed' }))).toBe('critical');
    expect(toPolicySeverity(change({ type: 'endpoint_removed' }))).toBe('critical');
    expect(toPolicySeverity(change())).toBe('high');
    expect(toPolicySeverity(change({ severity: 'risky' }))).toBe('medium');
    expect(toPolicySeverity(change({ severity: 'safe' }))).toBe('low');
  });
});
