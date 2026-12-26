import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RipplefixConfig } from '../../config/loader';
import type { BreakingChange } from '../../diff/engine';
import { SchemaContextProvider } from '../../knowledge/schema-context';
import type { CallSite } from '../../scanner/ast-walker';
import { DeterministicFixer, FixComplexity } from '../deterministic';

describe('DeterministicFixer', () => {
  const fixer = new DeterministicFixer();

  const config: RipplefixConfig = {
    api: {
      name: 'Payment API',
      spec: 'v2.yaml',
      reference_url: 'https://example.com/v1/openapi.json',
    },
    consumers: [],
    security: {},
    rules: { auto_pr: true, pr_labels: [] },
    mappings: [{ old_path: 'response.body.amount', new_path: 'response.body.amount_cents' }],
    notifications: {},
  };

  describe('scoreChangeComplexity', () => {
    it('classifies simple renames as LOW', () => {
      const change = {
        type: 'property_renamed',
        property: 'amount',
        newProperty: 'amount_cents',
        message: 'x',
      } as BreakingChange;
      expect(fixer.scoreChangeComplexity(change)).toBe(FixComplexity.LOW);
    });

    it('classifies semantic renames as MEDIUM', () => {
      const change = {
        type: 'property_renamed',
        property: 'name',
        newProperty: 'full_name',
        message: 'x',
      } as BreakingChange;
      expect(fixer.scoreChangeComplexity(change)).toBe(FixComplexity.MEDIUM);
    });

    it('classifies complex renames as HIGH', () => {
      const change = {
        type: 'property_renamed',
        property: 'created_at',
        newProperty: 'iso_timestamp',
        message: 'x',
      } as BreakingChange;
      expect(fixer.scoreChangeComplexity(change)).toBe(FixComplexity.HIGH);
    });

    it('classifies endpoint removal without replacement as AMBIGUOUS', () => {
      const change = {
        type: 'endpoint_removed',
        path: '/v1/charges',
        message: 'removed',
      } as BreakingChange;
      expect(fixer.scoreChangeComplexity(change)).toBe(FixComplexity.AMBIGUOUS);
    });
  });

  describe('applyFixes', () => {
    it('applies mapping-based deterministic renames', async () => {
      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-'));
      const filePath = join(testDir, 'payment.ts');
      writeFileSync(
        filePath,
        'const response = { amount: 100 };\nconst total = response.amount;\n',
        'utf8',
      );

      try {
        const change = {
          type: 'property_renamed',
          property: 'amount',
          newProperty: 'amount_cents',
          severity: 'breaking',
          message: 'renamed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 2,
          column: 11,
          node: null,
          change,
          matchText: 'response.amount',
          context: {
            surroundingCode: 'const total = response.amount;',
            objectChain: ['response', 'amount'],
          },
        };

        const outcome = await fixer.applyFixes([callSite], config, [change]);

        expect(outcome.fixedFiles[filePath]).toContain('amount_cents');
        expect(outcome.manualInterventions).toHaveLength(0);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('rewrites bare shorthand destructuring and its references', async () => {
      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-'));
      const filePath = join(testDir, 'users.ts');
      writeFileSync(
        filePath,
        'const { amount } = response.body;\nconst payload = { amount };\nreturn payload.amount;\n',
        'utf8',
      );

      try {
        const change = {
          type: 'property_renamed',
          property: 'amount',
          newProperty: 'amount_cents',
          severity: 'breaking',
          message: 'renamed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 1,
          column: 8,
          node: null,
          change,
          matchText: 'amount',
          context: {
            surroundingCode: 'const { amount } = response.body;',
            objectChain: ['response', 'body', 'amount'],
          },
        };

        const outcome = await fixer.applyFixes([callSite], config, [change]);

        expect(outcome.fixedFiles[filePath]).toBe(
          'const { amount_cents } = response.body;\nconst payload = { amount_cents };\nreturn payload.amount_cents;\n',
        );
        expect(outcome.manualInterventions).toHaveLength(0);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('rewrites a multiline shorthand binding without a trailing comma', async () => {
      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-'));
      const filePath = join(testDir, 'users.ts');
      writeFileSync(filePath, 'const {\n  amount\n} = response.body;\nreturn amount;\n', 'utf8');

      try {
        const change = {
          type: 'property_renamed',
          property: 'amount',
          newProperty: 'amount_cents',
          severity: 'breaking',
          message: 'renamed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 2,
          column: 2,
          node: null,
          change,
          matchText: 'amount',
          context: {
            surroundingCode: '  amount',
            objectChain: ['response', 'body', 'amount'],
          },
        };

        const outcome = await fixer.applyFixes([callSite], config, [change]);

        expect(outcome.fixedFiles[filePath]).toBe(
          'const {\n  amount_cents\n} = response.body;\nreturn amount_cents;\n',
        );
        expect(outcome.manualInterventions).toHaveLength(0);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('routes unfixable changes to manual interventions', async () => {
      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-'));
      const filePath = join(testDir, 'payment.ts');
      writeFileSync(filePath, 'const total = response.user_id;\n', 'utf8');

      try {
        const change = {
          type: 'property_removed',
          property: 'user_id',
          severity: 'breaking',
          message: 'user_id removed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 1,
          column: 11,
          node: null,
          change,
          matchText: 'response.user_id',
          context: {
            surroundingCode: 'const total = response.user_id;',
            objectChain: ['response', 'user_id'],
          },
        };

        const outcome = await fixer.applyFixes([callSite], config, [change]);

        expect(Object.keys(outcome.fixedFiles)).toHaveLength(0);
        expect(outcome.manualInterventions).toHaveLength(1);
      } finally {
        rmSync(testDir, { recursive: true, force: true });
      }
    });
    it('applies an LLM fix via splice when confidence is high', async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (() => ({
        ok: true,
        status: 200,
        json: () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  success: true,
                  fixedCode: 'const uuid = response.user_uuid;',
                  confidence: 90,
                  explanation: 'renamed',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }),
      })) as unknown as typeof fetch;

      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-llm-'));
      const filePath = join(testDir, 'payment.ts');
      writeFileSync(filePath, 'const total = response.user_id;\n', 'utf8');

      try {
        const fixer = new DeterministicFixer('sk-test');
        const change = {
          type: 'property_removed',
          property: 'user_id',
          severity: 'breaking',
          message: 'user_id removed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 1,
          column: 11,
          node: null,
          change,
          matchText: 'response.user_id',
          context: {
            surroundingCode: 'const total = response.user_id;',
            objectChain: ['response', 'user_id'],
          },
        };

        const outcome = await fixer.applyFixes([callSite], config, [change]);

        expect(outcome.fixedFiles[filePath]).toContain('user_uuid');
        expect(outcome.manualInterventions).toHaveLength(0);
      } finally {
        globalThis.fetch = originalFetch;
        rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('passes the target API schema to the LLM', async () => {
      let capturedPrompt = '';
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { messages: Array<{ content: string }> };
        capturedPrompt = body.messages[1]?.content ?? '';
        return {
          ok: true,
          status: 200,
          json: () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    success: true,
                    fixedCode: 'const total = response.user_uuid;',
                    confidence: 90,
                    explanation: 'renamed',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 20 },
          }),
        };
      }) as unknown as typeof fetch;

      const testDir = mkdtempSync(join(tmpdir(), 'ripplefix-fixer-schema-'));
      const filePath = join(testDir, 'payment.ts');
      writeFileSync(filePath, 'const total = response.user_id;\n', 'utf8');

      try {
        const fixer = new DeterministicFixer('sk-test');
        const change = {
          type: 'property_removed',
          property: 'user_id',
          severity: 'breaking',
          message: 'user_id removed',
        } as BreakingChange;
        const callSite: CallSite = {
          file: filePath,
          line: 1,
          column: 11,
          node: null,
          change,
          matchText: 'response.user_id',
          context: {
            surroundingCode: 'const total = response.user_id;',
            objectChain: ['response', 'user_id'],
          },
        };

        const provider = await SchemaContextProvider.create(
          join(process.cwd(), '__fixtures__', 'specs', 'payment-api-v2.yaml'),
        );
        const outcome = await fixer.applyFixes([callSite], config, [change], provider);

        expect(outcome.manualInterventions).toHaveLength(0);
        expect(capturedPrompt).toContain('## Target API Schema');
        expect(capturedPrompt).toContain('API: Payment API 2.0.0');
      } finally {
        globalThis.fetch = originalFetch;
        rmSync(testDir, { recursive: true, force: true });
      }
    });
  });
});
