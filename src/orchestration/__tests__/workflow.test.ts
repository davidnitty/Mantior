import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { AuditLogger } from '../../audit/logger';
import { RipplefixDatabase } from '../../state/database';
import { WorkflowEngine, type WorkflowContext } from '../workflow';

describe('WorkflowEngine', () => {
  let testDir: string;
  let dbPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-workflow-'));
    dbPath = join(testDir, 'test.db');
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
  });

  const engine = (): WorkflowEngine =>
    new WorkflowEngine(new AuditLogger(RipplefixDatabase.getInstance(dbPath)));

  async function waitForStatus(
    instance: WorkflowEngine,
    id: string,
    statuses: WorkflowContext['status'][],
    timeoutMs = 5000,
  ): Promise<WorkflowContext> {
    const started = Date.now();
    for (;;) {
      const ctx = instance.getStatus(id);
      if (ctx && statuses.includes(ctx.status)) {
        return ctx;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`Workflow did not reach ${statuses.join('/')} in time`);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }

  it('executes steps and completes', async () => {
    const instance = engine();
    const calls: string[] = [];
    const id = instance.startWorkflow(
      [
        {
          id: 's1',
          name: 'step one',
          action: async () => {
            calls.push('s1');
            return 1;
          },
        },
        {
          id: 's2',
          name: 'step two',
          action: async () => {
            calls.push('s2');
            return 2;
          },
        },
      ],
      { seed: true },
    );

    const ctx = await waitForStatus(instance, id, ['completed']);
    expect(ctx.status).toBe('completed');
    expect(calls).toEqual(['s1', 's2']);
  });

  it('retries failed steps', async () => {
    const instance = engine();
    let attempts = 0;
    const id = instance.startWorkflow(
      [
        {
          id: 'flaky',
          name: 'flaky step',
          retries: 2,
          action: async () => {
            attempts++;
            if (attempts < 3) {
              throw new Error('transient failure');
            }
            return 'ok';
          },
        },
      ],
      null,
    );

    const ctx = await waitForStatus(instance, id, ['completed']);
    expect(ctx.status).toBe('completed');
    expect(attempts).toBe(3);
  }, 15_000);

  it('runs rollbacks when a step fails', async () => {
    const instance = engine();
    const rolledBack: string[] = [];
    const id = instance.startWorkflow(
      [
        {
          id: 's1',
          name: 'first',
          rollback: async () => {
            rolledBack.push('s1');
          },
          action: async () => 'done',
        },
        {
          id: 's2',
          name: 'second',
          rollback: async () => {
            rolledBack.push('s2');
          },
          action: async () => {
            throw new Error('boom');
          },
        },
      ],
      null,
    );

    const ctx = await waitForStatus(instance, id, ['rolled_back', 'failed']);
    expect(ctx.status).toBe('rolled_back');
    expect(rolledBack).toEqual(['s2', 's1']);
  });

  it('waits for human approval and proceeds when approved', async () => {
    const instance = engine();
    const id = instance.startWorkflow(
      [
        {
          id: 'gated',
          name: 'gated step',
          requiresApproval: true,
          action: async () => 'approved-output',
        },
      ],
      null,
    );

    instance.once('approval:required', () => {
      instance.approve(id, 'gated', 'reviewer');
    });

    const ctx = await waitForStatus(instance, id, ['completed']);
    expect(ctx.status).toBe('completed');
    expect(ctx.output).toBe('approved-output');
  });

  it('runs a workflow to completion and resolves with its context', async () => {
    const instance = engine();
    const calls: string[] = [];
    const ctx = await instance.runWorkflow(
      [
        {
          id: 's1',
          name: 'step one',
          action: async () => {
            calls.push('s1');
            return 1;
          },
        },
        {
          id: 's2',
          name: 'step two',
          dependsOn: ['s1'],
          action: async () => {
            calls.push('s2');
            return 2;
          },
        },
      ],
      { seed: true },
      'tester',
    );

    expect(ctx.status).toBe('completed');
    expect(ctx.output).toBe(2);
    expect(ctx.initiator).toBe('tester');
    expect(calls).toEqual(['s1', 's2']);
  });

  it('resolves a failed workflow instead of throwing', async () => {
    const instance = engine();
    const ctx = await instance.runWorkflow(
      [
        {
          id: 'boom',
          name: 'explodes',
          action: async () => {
            throw new Error('nope');
          },
        },
      ],
      null,
    );

    expect(ctx.status).toBe('rolled_back');
    expect(ctx.errors[0]?.message).toBe('nope');
  });

  it('fails when approval is rejected', async () => {
    const instance = engine();
    const id = instance.startWorkflow(
      [
        {
          id: 'gated',
          name: 'gated step',
          requiresApproval: true,
          action: async () => 'never',
        },
      ],
      null,
    );

    instance.once('approval:required', () => {
      instance.reject(id, 'gated', 'reviewer');
    });

    const ctx = await waitForStatus(instance, id, ['failed']);
    expect(ctx.status).toBe('failed');
  });
});
