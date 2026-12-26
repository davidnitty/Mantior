import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { AuditLogger } from '../audit/logger';
import { AutonomyLevel, AutonomyManager } from '../autonomy/levels';
import { Orchestrator } from '../orchestrator';
import { ApprovalManager } from '../safety/approvals';
import { RipplefixDatabase } from '../state/database';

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
  '',
].join('\n');

const SPEC_V2 = SPEC_V1.replace(/ {8}- amount\n/, '        - amount_cents\n')
  .replace(/ {8}amount:\n/, '        amount_cents:\n')
  .replace('type: number', 'type: integer');

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function posix(path: string): string {
  return path.replace(/\\/g, '/');
}

describe('Orchestrator runbook wiring', () => {
  let testDir: string;
  let dbPath: string;
  let consumerRepo: string;
  let configPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-runbook-'));
    dbPath = join(testDir, 'test.db');
    consumerRepo = mkdtempSync(join(testDir, 'consumer-'));
    git(consumerRepo, ['init', '--quiet', '--initial-branch=main']);
    git(consumerRepo, ['config', 'user.email', 'test@example.com']);
    git(consumerRepo, ['config', 'user.name', 'Test']);
    git(consumerRepo, ['commit', '--allow-empty', '-m', 'init']);

    const specV1 = join(testDir, 'v1.yaml');
    const specV2 = join(testDir, 'v2.yaml');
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
        'mappings:',
        '  - old_path: "response.amount"',
        '    new_path: "response.amount_cents"',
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

  it('records the breaking-change runbook in the audit trail', async () => {
    const db = RipplefixDatabase.getInstance(dbPath);
    const audit = new AuditLogger(db);
    const orchestrator = new Orchestrator(undefined, {
      db,
      autonomy: new AutonomyManager(AutonomyLevel.EXECUTE_WITH_APPROVAL, db),
      approvals: new ApprovalManager(audit),
    });

    const result = await orchestrator.run(configPath);

    expect(result.workflowId).toBeDefined();

    const hits = audit.search({ action: 'runbook_started' });
    expect(hits).toHaveLength(1);
    expect(hits[0].metadata.runbookId).toBe('api-breaking-change');
  });
});
