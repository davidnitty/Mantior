import { relative } from 'node:path';

import { Octokit } from '@octokit/rest';

import { AuditLogger } from './audit/logger';
import { AutonomyLevel, AutonomyManager } from './autonomy/levels';
import { configHash, loadConfig, type MantiorConfig } from './config/loader';
import { costConfigFromEnv, CostController } from './cost-control';
import { DiffEngine, type BreakingChange } from './diff/engine';
import { ConfidenceCalculator } from './fixer/confidence';
import { DeterministicFixer } from './fixer/deterministic';
import { LLMRouter } from './fixer/llm-router';
import { applyTestFixtureFixes, type TestFixResult } from './fixer/test-fixture-fixer';
import { generatePRBody } from './github/pr-body-generator';
import { PRDeduplicator } from './github/pr-dedupe';
import { PROpener, type PROpeningResult } from './github/pr-opener';
import { GraphQLDiffEngine } from './graphql/diff';
import { GraphQLClientScanner } from './graphql/scanner';
import { SchemaContextProvider } from './knowledge/schema-context';
import { logger } from './logger';
import { errorsTotal, scansTotal } from './metrics';
import { Notifier } from './notifier';
import { workflowEngine, type WorkflowStep } from './orchestration/workflow';
import { PolicyEngine } from './policy/engine';
import { PolicyGate, type GateDecision } from './policy/gate';
import { approvalManager, type ApprovalManager } from './safety/approvals';
import { ASTWalker, type CallSite } from './scanner/ast-walker';
import { RepoCloner } from './scanner/repo-cloner';
import { MantiorDatabase, type AutonomyLog } from './state/database';
import { DEFAULT_VALIDATION_STEPS } from './validation/defaults';
import { ValidationRunner, type ValidationStepResult } from './validation/runner';

/**
 * Injectable collaborators. Defaults keep the production wiring: the
 * shared SQLite database, the persisted autonomy level, and the shared
 * approval manager (so approvals raised by a run reach the dashboard).
 */
export interface OrchestratorDependencies {
  db?: MantiorDatabase;
  autonomy?: AutonomyManager;
  approvals?: ApprovalManager;
}

export interface OrchestratorOptions {
  dryRun?: boolean;
  /** Environment used for approval gating (defaults to 'development'). */
  environment?: string;
  /** Who initiated the run — recorded in the audit trail. */
  initiator?: string;
}

export interface OrchestratorResult {
  status: 'success' | 'failed' | 'partial';
  changesDetected: number;
  consumersScanned: number;
  prsOpened: number;
  manualInterventions: number;
  errorsCount: number;
  durationSec: number;
  /** Workflow id for this run — look it up via GET /api/workflows/:id. */
  workflowId?: string;
  /** Breaking changes that policy or autonomy refused to automate. */
  changesRequiringReview?: number;
}

interface ConsumerOutcome {
  repo: string;
  language: string;
  callSitesFound: number;
  prOpened: boolean;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  manualInterventions: number;
  error?: string;
}

/** Per-consumer working state, carried across the workflow steps. */
interface ConsumerState {
  repo: string;
  language: string;
  branch: string;
  dir?: string;
  callSites: CallSite[];
  fixedFiles: Record<string, string>;
  manualInterventions: number;
  fixtureResults: TestFixResult[];
  validationResults: ValidationStepResult[];
  prOpened: boolean;
  prUrl?: string;
  prNumber?: number;
  prBranch?: string;
  error?: string;
}

/** Everything the workflow steps share while a run is in flight. */
interface RunState {
  config: MantiorConfig;
  changes: BreakingChange[];
  decisions: GateDecision[];
  /** Changes the fixer may touch (simulate mode and previews). */
  fixableChanges: BreakingChange[];
  /** Changes that will actually be delivered in a pull request. */
  prChanges: BreakingChange[];
  consumers: ConsumerState[];
  /** The target API the fixer migrates consumers to, when it can be read. */
  schemaProvider?: SchemaContextProvider;
}

interface StepDependencies {
  fixer: DeterministicFixer;
  opener: PROpener;
  deduper: PRDeduplicator;
  gate: PolicyGate;
  canOpenPrs: boolean;
  fixEnabled: boolean;
  userLevel: AutonomyLevel;
  initiator: string;
  environment: string;
}

/**
 * The core pipeline, expressed as a workflow.
 *
 * Every run is a `WorkflowEngine` workflow with six ordered steps —
 * diff, gate, scan, fix, validate, pr — and the `PolicyGate` is what
 * decides, per breaking change, whether the fixer may touch consumer code
 * at all. That decision used to be written to the audit trail and then
 * ignored; now it is enforced.
 */
export class Orchestrator {
  private readonly diffEngine = new DiffEngine();
  private readonly graphqlDiff = new GraphQLDiffEngine();
  private readonly cloner = new RepoCloner();
  private readonly walker = new ASTWalker();
  private readonly graphqlScanner = new GraphQLClientScanner();
  private readonly autonomyManager: AutonomyManager;
  private readonly confidenceCalculator = new ConfidenceCalculator();
  private readonly notifier: Notifier;
  private readonly db: MantiorDatabase;
  private readonly approvals: ApprovalManager;

  constructor(slackWebhook?: string, deps: OrchestratorDependencies = {}) {
    this.notifier = new Notifier(slackWebhook);
    this.db = deps.db ?? MantiorDatabase.getInstance();
    this.autonomyManager = deps.autonomy ?? new AutonomyManager(undefined, this.db);
    this.approvals = deps.approvals ?? approvalManager;
  }

  async run(configPath: string, options: OrchestratorOptions = {}): Promise<OrchestratorResult> {
    const started = Date.now();
    scansTotal.inc();

    let config: MantiorConfig;
    try {
      config = loadConfig(configPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error({ error: message }, 'Config load failed');
      this.recordFailedScan(configPath, message);
      throw error;
    }

    // Risk mitigation (Four Horsemen — Uncontrolled Costs): hard caps on LLM
    // spend, cost-aware model routing, and a HARD STOP once caps are hit.
    const costController = new CostController(costConfigFromEnv(), this.db, this.notifier);
    costController.beginScan();
    const llmRouter = new LLMRouter(costController);
    const costCheck = costController.canProceed();
    if (!costCheck.allowed) {
      logger.warn(
        { reason: costCheck.reason },
        'LLM cost caps already exhausted; LLM fallback disabled for this run',
      );
    }

    const fixer = new DeterministicFixer(process.env.OPENAI_API_KEY, llmRouter);
    const opener = new PROpener(config);
    const token = config.security.github_token ?? process.env.GITHUB_TOKEN;
    const deduper = new PRDeduplicator(
      new Octokit({ auth: token ?? '', userAgent: 'Mantior/1.0' }),
    );

    const userLevel = this.autonomyManager.getCurrentLevel();
    const canOpenPrs =
      config.rules.auto_pr &&
      !options.dryRun &&
      opener.enabled &&
      userLevel >= AutonomyLevel.EXECUTE_WITH_APPROVAL;
    const fixEnabled = userLevel >= AutonomyLevel.SIMULATE;

    if (!canOpenPrs) {
      logger.warn(
        {
          autoPr: config.rules.auto_pr,
          dryRun: options.dryRun ?? false,
          tokenConfigured: opener.enabled,
          autonomyLevel: AutonomyLevel[userLevel],
        },
        'PR opening disabled for this run',
      );
    }
    if (userLevel <= AutonomyLevel.RECOMMEND) {
      logger.warn(
        { autonomyLevel: AutonomyLevel[userLevel] },
        'Autonomy level: no code changes will be made (observe/recommend)',
      );
    }

    // The shared approval manager is used on purpose: approvals raised by
    // a run must show up on the dashboard's /api/approvals queue.
    const gate = new PolicyGate(
      new PolicyEngine(new AuditLogger(this.db), this.autonomyManager),
      this.autonomyManager,
      this.approvals,
    );

    const state: RunState = {
      config,
      changes: [],
      decisions: [],
      fixableChanges: [],
      prChanges: [],
      consumers: config.consumers.map(consumer => ({
        repo: consumer.repo,
        language: consumer.language,
        branch: consumer.branch,
        callSites: [],
        fixedFiles: {},
        manualInterventions: 0,
        fixtureResults: [],
        validationResults: [],
        prOpened: false,
      })),
    };

    const dependencies: StepDependencies = {
      fixer,
      opener,
      deduper,
      gate,
      canOpenPrs,
      fixEnabled,
      userLevel,
      initiator: options.initiator ?? 'mantior',
      environment: options.environment ?? 'development',
    };

    let workflowId = '';
    try {
      const workflow = await workflowEngine.runWorkflow(
        this.buildSteps(state, dependencies),
        { configPath },
        dependencies.initiator,
      );
      workflowId = workflow.workflowId;
      if (workflow.status === 'failed' || workflow.status === 'rolled_back') {
        logger.error(
          {
            status: workflow.status,
            errors: workflow.errors.map(error => error.message),
          },
          'Pipeline workflow did not complete',
        );
      }
    } finally {
      // No consumer source code outlives the run — clones are ephemeral.
      await this.cleanupClones(state);
    }

    const durationSec = (Date.now() - started) / 1000;
    const errorsCount = state.consumers.filter(consumer => consumer.error !== undefined).length;
    const prsOpened = state.consumers.filter(consumer => consumer.prOpened).length;
    const gatedChanges = state.decisions.filter(decision => !decision.applyFix).length;
    const manualInterventions =
      state.consumers.reduce((total, consumer) => total + consumer.manualInterventions, 0) +
      gatedChanges;
    const status =
      errorsCount === 0 ? 'success' : state.consumers.length === errorsCount ? 'failed' : 'partial';

    const consumers: ConsumerOutcome[] = state.consumers.map(consumer => ({
      repo: consumer.repo,
      language: consumer.language,
      callSitesFound: consumer.callSites.length,
      prOpened: consumer.prOpened,
      prUrl: consumer.prUrl,
      prNumber: consumer.prNumber,
      branch: consumer.prBranch,
      manualInterventions: consumer.manualInterventions,
      error: consumer.error,
    }));

    this.recordRun(configPath, {
      timestamp: new Date().toISOString(),
      duration: durationSec,
      changes_detected: state.changes.length,
      consumers_scanned: state.consumers.length,
      prs_opened: prsOpened,
      errors_count: errorsCount,
      status,
      consumers,
      autonomyLogs: this.buildAutonomyLogs(state, userLevel),
    });

    const summary: OrchestratorResult = {
      status,
      changesDetected: state.changes.length,
      consumersScanned: state.consumers.length,
      prsOpened,
      manualInterventions,
      errorsCount,
      durationSec,
      workflowId,
      changesRequiringReview: gatedChanges,
    };

    await this.notifier.notify({
      text: `🛡️ Mantior scan finished: ${state.changes.length} change(s), ${prsOpened} PR(s), ${errorsCount} error(s)`,
      fields: {
        status,
        changes: String(state.changes.length),
        prs: String(prsOpened),
        errors: String(errorsCount),
      },
    });

    logger.info({ ...summary }, 'Orchestrator run completed');
    return summary;
  }

  // ──────────────────────────────────────────────
  // WORKFLOW SHAPE
  // ──────────────────────────────────────────────

  /**
   * Six ordered steps. Each one is independently observable through
   * `GET /api/workflows/:id`, and the rollbacks discard the ephemeral
   * clones if a later step fails.
   */
  private buildSteps(state: RunState, deps: StepDependencies): WorkflowStep[] {
    return [
      {
        id: 'diff',
        name: 'Diff API specifications',
        action: () => this.diffStep(state),
      },
      {
        id: 'gate',
        name: 'Evaluate policy and autonomy',
        dependsOn: ['diff'],
        action: () => Promise.resolve(this.gateStep(state, deps)),
      },
      {
        id: 'scan',
        name: 'Locate call sites in consumers',
        dependsOn: ['gate'],
        action: () => this.scanStep(state),
        rollback: () => this.cleanupClones(state),
      },
      {
        id: 'fix',
        name: 'Apply fixes',
        dependsOn: ['scan'],
        action: () => this.fixStep(state, deps),
        rollback: () => this.cleanupClones(state),
      },
      {
        id: 'validate',
        name: 'Run validation sandbox',
        dependsOn: ['fix'],
        action: () => this.validateStep(state, deps),
      },
      {
        id: 'pr',
        name: 'Open pull requests',
        dependsOn: ['validate'],
        action: () => this.prStep(state, deps),
      },
    ];
  }

  // ──────────────────────────────────────────────
  // WORKFLOW STEPS
  // ──────────────────────────────────────────────

  /** Compare the live spec against the spec being shipped. */
  private async diffStep(state: RunState): Promise<number> {
    state.changes =
      state.config.api.protocol === 'graphql'
        ? await this.graphqlDiff.compare(state.config.api.reference_url, state.config.api.spec)
        : await this.diffEngine.compare(state.config.api.reference_url, state.config.api.spec);
    logger.info({ changeCount: state.changes.length }, 'Diff complete');

    // The LLM fixer has to see the API the consumer must migrate TO, not
    // just a description of how it changed. The target spec is loaded once
    // per run and narrowed per breaking change. GraphQL SDL is not an
    // OpenAPI document, so it carries no schema context.
    state.schemaProvider =
      state.config.api.protocol === 'graphql'
        ? undefined
        : await SchemaContextProvider.create(state.config.api.spec);

    return state.changes.length;
  }

  /**
   * Judge every breaking change against the policy rules, the autonomy dial
   * and the approval gates. The verdict decides what the fixer is allowed to
   * touch — this is the step that makes the autonomy levels real.
   */
  private gateStep(state: RunState, deps: StepDependencies): GateDecision[] {
    const affectedServices = state.config.consumers.map(consumer => consumer.repo);

    for (const change of state.changes) {
      const confidence = this.confidenceCalculator.calculate(change, {});
      const decision = deps.gate.evaluate(change, confidence, {
        consumerRepo: state.config.api.name,
        initiator: deps.initiator,
        autonomyLevel: deps.userLevel,
        affectedServices,
        environment: deps.environment,
        recordApprovals: true,
      });
      state.decisions.push(decision);

      logger.info(
        {
          change: change.message,
          type: change.type,
          level: AutonomyLevel[decision.level],
          action: decision.action,
          applyFix: decision.applyFix,
          requiresReview: decision.requiresReview,
          confidence: decision.confidence.score,
        },
        'Gate decision',
      );
    }

    state.fixableChanges = state.decisions
      .filter(decision => decision.applyFix)
      .map(decision => decision.change);
    state.prChanges = state.decisions
      .filter(decision => decision.openPR)
      .map(decision => decision.change);

    const gated = state.decisions.filter(decision => !decision.openPR).length;
    if (gated > 0) {
      logger.warn(
        { gated, total: state.decisions.length },
        'Some changes were not automated and need a human',
      );
    }

    return state.decisions;
  }

  /** Clone each consumer and locate the call sites that reference the changes. */
  private async scanStep(state: RunState): Promise<number> {
    let located = 0;

    for (const consumer of state.consumers) {
      try {
        consumer.dir = await this.cloner.clone(consumer.repo, consumer.branch);
        logger.info({ repo: consumer.repo }, 'Cloned consumer repository');

        consumer.callSites =
          state.config.api.protocol === 'graphql'
            ? await this.graphqlScanner.findCallSites(consumer.dir, state.changes)
            : await this.walker.findCallSites(consumer.dir, state.changes, consumer.language);

        located += consumer.callSites.length;
        logger.info(
          { repo: consumer.repo, callSites: consumer.callSites.length },
          'Call sites located',
        );
      } catch (error) {
        consumer.error = error instanceof Error ? error.message : String(error);
        logger.error({ repo: consumer.repo, error: consumer.error }, 'Consumer processing failed');
        errorsTotal.inc({ module: 'consumer' });
      }
    }

    return located;
  }

  /** Apply the gated fixes and remediate the test fixtures that go with them. */
  private async fixStep(state: RunState, deps: StepDependencies): Promise<void> {
    if (!deps.fixEnabled) {
      logger.info('Autonomy level: call sites located, but no fixes applied');
      return;
    }

    // When a PR will be opened, only the changes that PR actually carries
    // are applied — what a reviewer approves is exactly what they get. In
    // simulate / dry-run mode every fixable change is applied to the clone.
    const changesToFix = deps.canOpenPrs ? state.prChanges : state.fixableChanges;

    for (const consumer of state.consumers) {
      if (consumer.error !== undefined || consumer.dir === undefined) {
        continue;
      }

      try {
        const outcome = await deps.fixer.applyFixes(
          consumer.callSites,
          state.config,
          changesToFix,
          state.schemaProvider,
        );

        for (const [absolutePath, content] of Object.entries(outcome.fixedFiles)) {
          consumer.fixedFiles[toPosix(relative(consumer.dir, absolutePath))] = content;
        }
        consumer.manualInterventions = outcome.manualInterventions.length;

        logger.info(
          {
            repo: consumer.repo,
            files: Object.keys(consumer.fixedFiles).length,
            manual: consumer.manualInterventions,
          },
          'Fixes applied',
        );

        if (Object.keys(consumer.fixedFiles).length > 0) {
          // Test fixture remediation: update mocks/assertions for renamed
          // fields, merging the modified test files into the PR's fixed files.
          const fixtureRun = applyTestFixtureFixes(consumer.dir, changesToFix);
          for (const [absolutePath, content] of Object.entries(fixtureRun.fixedFiles)) {
            consumer.fixedFiles[toPosix(relative(consumer.dir, absolutePath))] = content;
          }
          consumer.fixtureResults = fixtureRun.results;

          if (fixtureRun.results.length > 0) {
            logger.info(
              { repo: consumer.repo, testFiles: fixtureRun.results.length },
              'Test fixtures updated to match the new API contract',
            );
          }
        }
      } catch (error) {
        consumer.error = error instanceof Error ? error.message : String(error);
        logger.error({ repo: consumer.repo, error: consumer.error }, 'Consumer processing failed');
        errorsTotal.inc({ module: 'consumer' });
      }
    }
  }

  /**
   * Run the consumer's validation pipeline inside the Warden sandbox. A
   * failure never blocks the PR — it only flips the verdict to MANUAL REVIEW
   * REQUIRED in the body.
   */
  private async validateStep(state: RunState, deps: StepDependencies): Promise<void> {
    if (!deps.canOpenPrs) {
      return;
    }

    for (const consumer of state.consumers) {
      if (consumer.error !== undefined || consumer.dir === undefined) {
        continue;
      }
      if (Object.keys(consumer.fixedFiles).length === 0) {
        continue;
      }
      consumer.validationResults = await this.runValidation(consumer.dir, state.config);
    }
  }

  /** Open the deduplicated pull requests. */
  private async prStep(state: RunState, deps: StepDependencies): Promise<void> {
    if (!deps.canOpenPrs) {
      logger.info('PR skipped (disabled, dry-run, or missing token)');
      return;
    }

    for (const consumer of state.consumers) {
      if (consumer.error !== undefined || consumer.dir === undefined) {
        continue;
      }
      if (Object.keys(consumer.fixedFiles).length === 0) {
        continue;
      }

      try {
        const parsed = parseRepoForPr(consumer.repo);
        if (parsed) {
          const existing = await deps.deduper.findExistingPR(
            parsed.owner,
            parsed.repo,
            '',
            state.changes,
          );
          if (existing.exists) {
            logger.info(
              { repo: consumer.repo, prUrl: existing.prUrl },
              'PR already open; skipping',
            );
            consumer.prOpened = true;
            consumer.prUrl = existing.prUrl;
            consumer.prNumber = existing.prNumber;
            continue;
          }
        }

        // Anything the gate held back is named explicitly in the PR body —
        // Mantior never drops a breaking change silently.
        const manualReview = state.decisions
          .filter(decision => !decision.openPR)
          .map(decision => ({ change: decision.change, reason: decision.reason }));

        const prBody = generatePRBody(
          state.changes,
          Object.keys(consumer.fixedFiles),
          consumer.validationResults,
          consumer.fixtureResults,
          {
            autonomyLevel: deps.userLevel,
            manualReview,
          },
        );

        const result: PROpeningResult = await deps.opener.createPR(
          consumer.dir,
          consumer.repo,
          consumer.branch,
          consumer.fixedFiles,
          state.changes,
          {
            labels: state.config.rules.pr_labels,
            reviewers: state.config.rules.default_reviewer
              ? [state.config.rules.default_reviewer]
              : undefined,
            prBody,
          },
        );

        consumer.prOpened = true;
        consumer.prUrl = result.prUrl;
        consumer.prNumber = result.prNumber;
        consumer.prBranch = result.branchName;
      } catch (error) {
        consumer.error = error instanceof Error ? error.message : String(error);
        logger.error({ repo: consumer.repo, error: consumer.error }, 'Consumer processing failed');
        errorsTotal.inc({ module: 'consumer' });
      }
    }
  }

  // ──────────────────────────────────────────────
  // VALIDATION SANDBOX
  // ──────────────────────────────────────────────

  /**
   * Run the consumer's validation pipeline (install → type-check → test →
   * build) inside the Warden sandbox. Steps come from mantior.yaml
   * `validation.steps`, falling back to sensible defaults; an empty/disabled
   * config or a sandbox crash never blocks the PR.
   */
  private async runValidation(
    repoDir: string,
    config: MantiorConfig,
  ): Promise<ValidationStepResult[]> {
    const vcfg = config.validation;
    if (vcfg && !vcfg.enabled) {
      logger.info('Validation disabled in config; skipping sandbox');
      return [];
    }

    const steps = vcfg && vcfg.steps.length > 0 ? vcfg.steps : DEFAULT_VALIDATION_STEPS;
    const packageManager = vcfg?.package_manager ?? 'auto';
    const started = Date.now();

    try {
      const results = await new ValidationRunner().run(repoDir, steps, packageManager);
      const passed = results.filter(step => step.success).length;
      logger.info(
        {
          repo: repoDir,
          passed,
          total: results.length,
          durationSec: (Date.now() - started) / 1000,
        },
        'Validation sandbox complete',
      );
      return results;
    } catch (error) {
      // Decision #2: validation problems open the PR anyway (verdict flips),
      // so a crash here degrades to "no data" instead of failing the run.
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Validation sandbox crashed; continuing without validation results',
      );
      return [];
    }
  }

  // ──────────────────────────────────────────────
  // PERSISTENCE
  // ──────────────────────────────────────────────

  /** One audit row per breaking change, with the decision that was enforced. */
  private buildAutonomyLogs(
    state: RunState,
    requestedLevel: AutonomyLevel,
  ): Array<Omit<AutonomyLog, 'id'>> {
    return state.decisions.map(decision => ({
      timestamp: new Date().toISOString(),
      scan_id: 0,
      change_type: decision.change.type,
      change_message: decision.change.message,
      requested_level: requestedLevel,
      effective_level: decision.level,
      action_taken: decision.action,
      confidence_score: decision.confidence.score,
      requires_approval: decision.requiresReview,
    }));
  }

  private recordRun(
    configPath: string,
    run: {
      timestamp: string;
      duration: number;
      changes_detected: number;
      consumers_scanned: number;
      prs_opened: number;
      errors_count: number;
      status: 'success' | 'failed' | 'partial';
      consumers: ConsumerOutcome[];
      autonomyLogs: Array<Omit<AutonomyLog, 'id'>>;
    },
  ): void {
    try {
      const scanId = this.db.insertScan({
        timestamp: run.timestamp,
        duration: run.duration,
        changes_detected: run.changes_detected,
        consumers_scanned: run.consumers_scanned,
        prs_opened: run.prs_opened,
        errors_count: run.errors_count,
        status: run.status,
        config_hash: configHash(configPath),
      });
      for (const log of run.autonomyLogs) {
        this.db.insertAutonomyLog({ ...log, scan_id: scanId });
      }
      for (const consumer of run.consumers) {
        this.db.insertConsumer({
          scan_id: scanId,
          repo: consumer.repo,
          branch: consumer.branch ?? 'main',
          language: consumer.language,
          call_sites_found: consumer.callSitesFound,
          pr_opened: consumer.prOpened,
          pr_url: consumer.prUrl,
        });
        if (consumer.prOpened && consumer.prNumber !== undefined) {
          this.db.insertPR({
            scan_id: scanId,
            repo: consumer.repo,
            pr_url: consumer.prUrl ?? '',
            pr_number: consumer.prNumber,
            branch: consumer.branch ?? `mantior/auto-fix-${Date.now()}`,
            status: 'open',
            created_at: run.timestamp,
            changes: '[]',
          });
        }
      }
      for (const consumer of run.consumers) {
        if (consumer.error) {
          this.db.insertError({
            scan_id: scanId,
            timestamp: run.timestamp,
            module: 'consumer',
            type: 'scan_error',
            message: consumer.error,
          });
        }
      }
    } catch (dbError) {
      logger.error({ error: dbError }, 'Failed to persist scan results');
    }
  }

  private recordFailedScan(configPath: string, message: string): void {
    try {
      const scanId = this.db.insertScan({
        timestamp: new Date().toISOString(),
        duration: 0,
        changes_detected: 0,
        consumers_scanned: 0,
        prs_opened: 0,
        errors_count: 1,
        status: 'failed',
        config_hash: configHash(configPath),
      });
      this.db.insertError({
        scan_id: scanId,
        timestamp: new Date().toISOString(),
        module: 'orchestrator',
        type: 'fatal',
        message,
      });
    } catch (dbError) {
      logger.error({ error: dbError }, 'Failed to record scan in database');
    }
  }

  /** Remove every ephemeral consumer clone. Safe to call more than once. */
  private async cleanupClones(state: RunState): Promise<void> {
    for (const consumer of state.consumers) {
      if (consumer.dir === undefined) {
        continue;
      }
      const dir = consumer.dir;
      consumer.dir = undefined;
      try {
        await this.cloner.cleanup(dir);
      } catch (error) {
        logger.warn(
          { repo: consumer.repo, error: error instanceof Error ? error.message : String(error) },
          'Consumer cleanup failed',
        );
      }
    }
  }
}

// ──────────────────────────────────────────────
// HELPERS
// ──────────────────────────────────────────────

function parseRepoForPr(repo: string): { owner: string; repo: string } | null {
  const trimmed = repo.trim().replace(/^git@/, '');
  const match = /(?:github\.com[/:])?([^/]+)\/([^/]+?)(?:\.git)?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const owner = match[1] ?? '';
  const name = match[2] ?? '';
  return owner !== '' && name !== '' ? { owner, repo: name } : null;
}

function toPosix(value: string): string {
  return value.split('\\').join('/');
}
