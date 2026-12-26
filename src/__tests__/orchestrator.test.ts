import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { AuditLogger } from '../audit/logger';
import { AutonomyLevel, AutonomyManager } from '../autonomy/levels';
import { workflowEngine } from '../orchestration/workflow';
import { Orchestrator } from '../orchestrator';
import { ApprovalManager } from '../safety/approvals';
import { SafetyAuditLogger } from '../safety/audit';
import { IdempotencyManager } from '../safety/idempotency';
import { DEFAULT_RATE_LIMITS, RateLimiter } from '../safety/rate-limit';
import { TimeoutManager } from '../safety/timeouts';
import type { ASTWalker } from '../scanner/ast-walker';
import { RipplefixDatabase } from '../state/database';

const CONSUMER_SOURCE = [
  'export async function createCharge(api: any) {',
  '  const response = await api.createCharge({ amount: 100 });',
  '  console.log(response.amount);',
  '  const total = response.amount + 50;',
  '  return total;',
  '}',
].join('\n');

/**
 * Same schema name on both sides, so the differ sees a property *rename*
 * rather than a whole-schema removal — which is what a consumer would
 * actually have to migrate.
 */
const SPEC_V1 = [
  'openapi: 3.0.0',
  'info:',
  '  title: Payment API',
  '  version: 1.0.0',
  'paths:',
  '  /v1/charges:',
  '    post:',
  '      summary: Create a charge',
  '      responses:',
  "        '201':",
  '          description: Created',
  '          content:',
  '            application/json:',
  '              schema:',
  "                $ref: '#/components/schemas/Charge'",
  'components:',
  '  schemas:',
  '    Charge:',
  '      type: object',
  '      required:',
  '        - amount',
  '      properties:',
  '        amount:',
  '          type: number',
  '          description: Amount in dollars',
  '        currency:',
  '          type: string',
  '',
].join('\n');

const SPEC_V2 = SPEC_V1.replace('        - amount\n', '        - amount_cents\n')
  .replace('        amount:\n', '        amount_cents:\n')
  .replace('type: number', 'type: integer')
  .replace('Amount in dollars', 'Amount in cents');

/** Local git repo as a stand-in for a hosted consumer — no network needed. */
function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function posix(path: string): string {
  return path.split('\\').join('/');
}

describe('Orchestrator wired pipeline', () => {
  let testDir: string;
  let dbPath: string;
  let consumerRepo: string;
  let configPath: string;
  let specV1: string;
  let specV2: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-orchestrator-'));
    dbPath = join(testDir, 'test.db');
    consumerRepo = join(testDir, 'consumer');

    mkdirSync(join(consumerRepo, 'src'), { recursive: true });
    writeFileSync(join(consumerRepo, 'src', 'checkout.ts'), CONSUMER_SOURCE);

    git(consumerRepo, ['init', '-b', 'main']);
    git(consumerRepo, ['add', '-A']);
    git(consumerRepo, [
      '-c',
      'user.email=test@ripplefix.dev',
      '-c',
      'user.name=Ripplefix Test',
      'commit',
      '-m',
      'initial commit',
    ]);

    specV1 = join(testDir, 'payment-api-v1.yaml');
    specV2 = join(testDir, 'payment-api-v2.yaml');
    writeFileSync(specV1, SPEC_V1);
    writeFileSync(specV2, SPEC_V2);

    configPath = join(testDir, 'ripplefix.yaml');
    writeFileSync(
      configPath,
      [
        'api:',
        '  name: "Payment API"',
        `  spec: "${posix(specV2)}"`,
        `  reference_url: "${posix(specV1)}"`,
        'consumers:',
        `  - repo: "${posix(consumerRepo)}"`,
        '    branch: "main"',
        '    language: "typescript"',
        'rules:',
        '  auto_pr: false',
        '  pr_labels: ["ripplefix-test"]',
        'validation:',
        '  enabled: false',
        '',
      ].join('\n'),
    );
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  function buildOrchestrator(level: AutonomyLevel): {
    orchestrator: Orchestrator;
    db: RipplefixDatabase;
  } {
    const db = RipplefixDatabase.getInstance(dbPath);
    const orchestrator = new Orchestrator(undefined, {
      db,
      autonomy: new AutonomyManager(level, db),
      approvals: new ApprovalManager(new SafetyAuditLogger(db)),
    });
    return { orchestrator, db };
  }

  it('runs diff, gate, scan and fix as a single workflow', async () => {
    const { orchestrator, db } = buildOrchestrator(AutonomyLevel.EXECUTE_WITH_APPROVAL);

    const result = await orchestrator.run(configPath, { dryRun: true });

    expect(result.status).toBe('success');
    expect(result.errorsCount).toBe(0);
    expect(result.changesDetected).toBeGreaterThan(0);
    expect(result.consumersScanned).toBe(1);
    expect(result.workflowId).toBeDefined();

    // The run really went through the workflow engine, not around it.
    const workflow = workflowEngine.getStatus(result.workflowId as string);
    expect(workflow?.status).toBe('completed');

    // The scan step cloned the consumer and located the call sites.
    const scan = db.getLatestScan();
    expect(scan).toBeDefined();
    const consumers = db.getConsumersForScan(scan?.id as number);
    expect(consumers[0]?.call_sites_found).toBeGreaterThan(0);

    // Every detected change produced an enforced decision.
    const autonomyLogs = db.getRecentAutonomyLogs(100);
    expect(autonomyLogs).toHaveLength(result.changesDetected);
    expect(autonomyLogs.some(log => log.action_taken === 'pr_with_approval')).toBe(true);
  });

  it('holds every change back at autonomy level 1', async () => {
    const { orchestrator } = buildOrchestrator(AutonomyLevel.OBSERVE);

    const result = await orchestrator.run(configPath, { dryRun: true });

    expect(result.changesDetected).toBeGreaterThan(0);
    // Nothing may be opened as a PR, so every change needs a human.
    expect(result.changesRequiringReview).toBe(result.changesDetected);
    expect(result.prsOpened).toBe(0);
  });

  it('does not touch consumer code at autonomy level 2', async () => {
    const { orchestrator } = buildOrchestrator(AutonomyLevel.RECOMMEND);

    const result = await orchestrator.run(configPath, { dryRun: true });

    expect(result.changesRequiringReview).toBe(result.changesDetected);
    expect(result.manualInterventions).toBeGreaterThanOrEqual(result.changesDetected);
  });

  it('reports what a dry run would have changed', async () => {
    const { orchestrator } = buildOrchestrator(AutonomyLevel.EXECUTE_WITH_APPROVAL);

    const result = await orchestrator.run(configPath, { dryRun: true });

    expect(result.dryRun).toBeDefined();
    expect(result.dryRun?.consumers).toBe(1);
    expect(Array.isArray(result.dryRun?.changedFiles)).toBe(true);
    expect(result.dryRun?.risk).toBeDefined();
    expect(result.dryRun?.warnings.join(' ')).toContain('dry-run');
  });

  it('replays a fix instead of paying for it twice', async () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const audit = new AuditLogger(db);
    const orchestrator = new Orchestrator(undefined, {
      db,
      autonomy: new AutonomyManager(AutonomyLevel.EXECUTE_WITH_APPROVAL, db),
      approvals: new ApprovalManager(audit),
      idempotency: new IdempotencyManager(audit),
    });

    await orchestrator.run(configPath);
    await orchestrator.run(configPath);

    // The second run recognises the identical change set and reuses the
    // cached fix instead of fixing (and paying for) it again.
    const hits = audit.search({ action: 'idempotency_hit' });
    expect(hits).toHaveLength(1);
  });

  it('fails a consumer whose scan hangs instead of hanging the run', async () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const audit = new AuditLogger(db);
    // A scanner that never resolves - the orchestrator's per-operation
    // timeout is what fails the consumer, not the scheduler.
    const hangingScanner = {
      async findCallSites(): Promise<never[]> {
        await new Promise<never>(() => undefined);
        return [];
      },
    } as unknown as ASTWalker;
    const orchestrator = new Orchestrator(undefined, {
      db,
      autonomy: new AutonomyManager(AutonomyLevel.EXECUTE_WITH_APPROVAL, db),
      approvals: new ApprovalManager(audit),
      scanner: hangingScanner,
      // 50ms is well under the default 10-minute consumer_scan cap, and
      // always long enough for the hanging scanner to still be waiting.
      timeouts: new TimeoutManager({ byAction: { consumer_scan: 50 } }, audit),
    });

    const result = await orchestrator.run(configPath, { dryRun: true });

    // The consumer is failed loudly, and the run still finishes.
    expect(result.errorsCount).toBe(1);
    const errors = db.getErrorsForScan(db.getLatestScan()?.id as number);
    expect(errors[0]?.message).toContain('timed out');
    // The timeout is audited, so it stays visible after the fact.
    expect(audit.search({ action: 'timeout_occurred' }).length).toBeGreaterThan(0);
  }, 10_000);

  it('does not open more pull requests than the rate limit allows', async () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const audit = new AuditLogger(db);
    const rateLimiter = new RateLimiter(new SafetyAuditLogger(db));
    // The budget for this repository is already spent.
    for (let attempt = 0; attempt < DEFAULT_RATE_LIMITS.githubPr.maxRequests; attempt++) {
      rateLimiter.allow({
        key: posix(consumerRepo),
        action: 'pr_create',
        limit: DEFAULT_RATE_LIMITS.githubPr,
      });
    }

    const autoPrConfig = join(testDir, 'ripplefix-auto-pr.yaml');
    writeFileSync(
      autoPrConfig,
      [
        'api:',
        '  name: "Payment API"',
        `  spec: "${posix(specV2)}"`,
        `  reference_url: "${posix(specV1)}"`,
        'consumers:',
        `  - repo: "${posix(consumerRepo)}"`,
        '    branch: "main"',
        '    language: "typescript"',
        'rules:',
        '  auto_pr: true',
        '  pr_labels: ["ripplefix-test"]',
        'mappings:',
        '  - old_path: "response.amount"',
        '    new_path: "response.amount_cents"',
        'validation:',
        '  enabled: false',
        '',
      ].join('\n'),
    );

    const orchestrator = new Orchestrator(undefined, {
      db,
      autonomy: new AutonomyManager(AutonomyLevel.EXECUTE_WITH_APPROVAL, db),
      approvals: new ApprovalManager(audit),
      rateLimiter,
    });

    const result = await orchestrator.run(autoPrConfig);

    // The pull request is skipped - loudly, not silently.
    expect(result.prsOpened).toBe(0);
    const errors = db.getErrorsForScan(db.getLatestScan()?.id as number);
    expect(errors[0]?.message).toContain('rate limit');
  });
  it('records a failed scan when the config is missing', async () => {
    const { orchestrator, db } = buildOrchestrator(AutonomyLevel.EXECUTE_WITH_APPROVAL);

    await expect(orchestrator.run(join(testDir, 'nope.yaml'))).rejects.toThrow();

    const scan = db.getLatestScan();
    expect(scan?.status).toBe('failed');
  });
});
