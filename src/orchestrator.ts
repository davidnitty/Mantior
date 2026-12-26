import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { AuditLogger } from './audit/logger';
import { AutonomyLevel, AutonomyManager } from './autonomy/levels';
import { configHash, loadConfig, type RipplefixConfig } from './config/loader';
import { costConfigFromEnv, CostController } from './cost-control';
import { DiffEngine, type BreakingChange } from './diff/engine';
import {
  computeMigrationRiskScore,
  estimateMigrationTax,
  migrationTaxAssumptions,
  type ExecutiveSummary,
  type MigrationRiskScore,
  type MigrationTaxEstimate,
} from './economics/migration-tax';
import { ConfidenceCalculator } from './fixer/confidence';
import { DeterministicFixer } from './fixer/deterministic';
import { LLMRouter } from './fixer/llm-router';
import { applyTestFixtureFixes, type TestFixResult } from './fixer/test-fixture-fixer';
import { generateMigrationGraph } from './github/migration-graph';
import { generatePRBody } from './github/pr-body-generator';
import { PRDeduplicator } from './github/pr-dedupe';
import { PROpener, type PROpeningResult } from './github/pr-opener';
import { GraphQLDiffEngine } from './graphql/diff';
import { GraphQLClientScanner } from './graphql/scanner';
import { RunbookRepository } from './knowledge/runbooks';
import { SchemaContextProvider } from './knowledge/schema-context';
import { logger } from './logger';
import { errorsTotal, migrationRiskScore, scansTotal } from './metrics';
import { metrics } from './monitoring/metrics';
import { Notifier } from './notifier';
import { workflowEngine, type WorkflowStep } from './orchestration/workflow';
import type { PlatformClient, PlatformKind, RepoRef } from './platforms/platform';
import { createPlatformClient, resolveRepo } from './platforms/registry';
import { PolicyEngine } from './policy/engine';
import { PolicyGate, type GateDecision } from './policy/gate';
import { approvalManager, type ApprovalManager } from './safety/approvals';
import { SafetyAuditLogger } from './safety/audit';
import { DryRunManager, type DryRunResult, type StateSnapshot } from './safety/dry-run';
import { idempotencyManager, type IdempotencyManager } from './safety/idempotency';
import { permissionManager, type PermissionManager } from './safety/permissions';
import { DEFAULT_RATE_LIMITS, RateLimiter } from './safety/rate-limit';
import { TimeoutManager } from './safety/timeouts';
import { ASTWalker, type CallSite } from './scanner/ast-walker';
import { RepoCloner } from './scanner/repo-cloner';
import { RipplefixDatabase, type AutonomyLog } from './state/database';
import { DEFAULT_VALIDATION_STEPS } from './validation/defaults';
import { ValidationRunner, type ValidationStepResult } from './validation/runner';
import { MigrationService } from './verification/service';

/**
 * Injectable collaborators. Defaults keep the production wiring: the
 * shared SQLite database, the persisted autonomy level, and the shared
 * approval manager (so approvals raised by a run reach the dashboard).
 */
export interface OrchestratorDependencies {
  db?: RipplefixDatabase;
  autonomy?: AutonomyManager;
  approvals?: ApprovalManager;
  /** Least-privilege checks for the decision layer. */
  permissions?: PermissionManager;
  /** Replay protection; shared so a replayed run is recognised. */
  idempotency?: IdempotencyManager;
  /** Per-operation timeouts; injected so a test can shorten them. */
  timeouts?: TimeoutManager;
  /** Per-scope rate limiting for the actions a run performs. */
  rateLimiter?: RateLimiter;
  /** The incident procedures a run follows when an API breaks. */
  runbooks?: RunbookRepository;
  /** A test-only scanner; replaces the AST walker so a hang can be simulated deterministically. */
  scanner?: ASTWalker;
  /** A test-only cloner; replaces the repo cloner so a hang can be simulated deterministically. */
  cloner?: RepoCloner;
}

export interface OrchestratorOptions {
  dryRun?: boolean;
  /** Environment used for approval gating (defaults to 'development'). */
  environment?: string;
  /** Who initiated the run — recorded in the audit trail. */
  initiator?: string;
}

/** What a dry run would have changed. */
export interface DryRunSummary {
  /** Consumers that were simulated. */
  consumers: number;
  /** Files the simulation would have changed. */
  changedFiles: string[];
  /** Highest risk across the simulated actions. */
  risk: 'low' | 'medium' | 'high' | 'critical';
  warnings: string[];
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
  /** Present in dry-run mode: what the run would have changed. */
  dryRun?: DryRunSummary;
  /** Migration risk score for this run (0-100) with the factors behind it. */
  migrationRisk?: MigrationRiskScore;
  /** Estimated engineering time and cost this run avoids, if the PRs merge. */
  migrationTax?: MigrationTaxEstimate;
}

interface ConsumerOutcome {
  repo: string;
  language: string;
  callSitesFound: number;
  prOpened: boolean;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  /** The platform the consumer's pull request lives on. */
  platform?: PlatformKind;
  manualInterventions: number;
  error?: string;
}

/** Identity of the API a run migrates consumers to. */
function specIdentity(config: RipplefixConfig): string {
  return typeof config.api.spec === 'string' ? config.api.spec : 'inline-spec';
}

/** Content fingerprint, used to diff a consumer before and after a fix. */
function hashContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

const RISK_ORDER: Record<DryRunSummary['risk'], number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

function riskRank(risk: DryRunSummary['risk']): number {
  return RISK_ORDER[risk];
}

/**
 * A stable reason code for a change that needs a human.
 *
 * A metric label is not a log: the set of reasons has to stay small, so the
 * gate's free-text reason is reduced to a handful of codes.
 */
function manualReason(decision: GateDecision): string {
  if (decision.policyAction.type === 'deny' || decision.policyAction.type === 'rollback') {
    return 'policy_denied';
  }
  if (decision.action === 'manual_required') {
    return 'not_automatable';
  }
  if (decision.policyAction.type === 'flag') {
    return 'low_confidence';
  }
  if (decision.policyAction.type === 'approve') {
    return 'approval_required';
  }
  return 'autonomy_capped';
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
  /** The platform the consumer's pull request lives on. */
  platform?: PlatformKind;
  /** The fix was replayed from the idempotency cache. */
  replayed?: boolean;
  error?: string;
}

/** The outcome of fixing one consumer. */
interface ConsumerFix {
  /** Consumer-relative file path -> patched content. */
  fixedFiles: Record<string, string>;
  manualInterventions: number;
  fixtureResults: TestFixResult[];
}

/** Everything the workflow steps share while a run is in flight. */
interface RunState {
  config: RipplefixConfig;
  /** Run-scoped id, used as the reference for the dry-run audit trail. */
  runId: string;
  /** True when the run simulates instead of delivering. */
  dryRun: boolean;
  /** One simulation per consumer. */
  dryRunResults: DryRunResult[];
  changes: BreakingChange[];
  decisions: GateDecision[];
  /** Changes the fixer may touch (simulate mode and previews). */
  fixableChanges: BreakingChange[];
  /** Changes that will actually be delivered in a pull request. */
  prChanges: BreakingChange[];
  consumers: ConsumerState[];
  /** The target API the fixer migrates consumers to, when it can be read. */
  schemaProvider?: SchemaContextProvider;
  /** The manual steps of the breaking-change runbook. */
  checklist: string[];
  /** The executive layer of the run: risk score and estimated tax avoided. */
  executive?: ExecutiveSummary;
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
  /** The run simulates instead of delivering. */
  dryRun: boolean;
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
  private readonly cloner: RepoCloner;
  private readonly walker: ASTWalker;
  private readonly graphqlScanner = new GraphQLClientScanner();
  private readonly autonomyManager: AutonomyManager;
  private readonly confidenceCalculator = new ConfidenceCalculator();
  private readonly notifier: Notifier;
  private readonly db: RipplefixDatabase;
  private readonly approvals: ApprovalManager;
  private readonly permissions: PermissionManager;
  private readonly idempotency: IdempotencyManager;
  private readonly dryRunManager: DryRunManager;
  private readonly timeouts: TimeoutManager;
  private readonly rateLimiter: RateLimiter;
  private readonly runbooks: RunbookRepository;
  private readonly migrations: MigrationService;

  constructor(slackWebhook?: string, deps: OrchestratorDependencies = {}) {
    this.notifier = new Notifier(slackWebhook);
    this.db = deps.db ?? RipplefixDatabase.getInstance();
    this.autonomyManager = deps.autonomy ?? new AutonomyManager(undefined, this.db);
    this.approvals = deps.approvals ?? approvalManager;
    this.permissions = deps.permissions ?? permissionManager;
    this.idempotency = deps.idempotency ?? idempotencyManager;
    this.dryRunManager = new DryRunManager(new SafetyAuditLogger(this.db));
    // Nothing in a run hangs forever, and no repository is flooded with PRs.
    this.timeouts = deps.timeouts ?? new TimeoutManager({}, new SafetyAuditLogger(this.db));
    this.rateLimiter = deps.rateLimiter ?? new RateLimiter(new SafetyAuditLogger(this.db));
    this.runbooks = deps.runbooks ?? new RunbookRepository(new AuditLogger(this.db));
    this.cloner = deps.cloner ?? new RepoCloner();
    this.walker = deps.scanner ?? new ASTWalker();
    this.migrations = new MigrationService({
      db: this.db,
      cloner: this.cloner,
      walker: this.walker,
      graphqlScanner: this.graphqlScanner,
    });
  }

  async run(configPath: string, options: OrchestratorOptions = {}): Promise<OrchestratorResult> {
    const started = Date.now();
    scansTotal.inc();

    let config: RipplefixConfig;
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
    const clientFor = (ref: RepoRef): PlatformClient => createPlatformClient(ref, config.security);
    const deduper = new PRDeduplicator(clientFor);

    const userLevel = this.autonomyManager.getCurrentLevel();
    metrics.autonomyLevel.set(userLevel);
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
      this.permissions,
    );

    const state: RunState = {
      config,
      runId: `run_${Date.now().toString(36)}`,
      dryRun: options.dryRun ?? false,
      dryRunResults: [],
      changes: [],
      decisions: [],
      fixableChanges: [],
      prChanges: [],
      checklist: [],
      consumers: config.consumers.map(consumer => ({
        repo: consumer.repo,
        language: consumer.language,
        branch: consumer.branch,
        platform: consumer.platform,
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
      initiator: options.initiator ?? 'ripplefix',
      environment: options.environment ?? 'development',
      dryRun: options.dryRun ?? false,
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
      platform: consumer.platform,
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

    // The executive layer: the risk score per affected repository.
    const executive = state.executive ?? this.buildExecutiveSummary(state);
    this.recordExecutiveMetrics(executive, state);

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
      dryRun: state.dryRun ? this.summarizeDryRun(state) : undefined,
      migrationRisk: executive.risk,
      migrationTax: executive.tax,
    };

    await this.notifier.notify({
      text: `🛡️ Ripplefix scan finished: ${state.changes.length} change(s), ${prsOpened} PR(s), ${errorsCount} error(s)`,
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

    // The response procedure for a breaking API change. Its automated steps
    // are the ones this pipeline performs; the manual ones become a
    // checklist on the pull request, so nobody is left guessing what is
    // still expected of them.
    state.checklist = await this.runbookChecklist(state.changes.length, state.config.api.name);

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
   * The manual steps of the breaking-change runbook — the work Ripplefix
   * cannot do on its own.
   */
  private async runbookChecklist(changes: number, api: string): Promise<string[]> {
    if (changes === 0) {
      return [];
    }

    const runbook = this.runbooks.getRunbook('breaking_change_detected');
    if (!runbook) {
      return [];
    }

    const result = await this.runbooks.executeRunbook(runbook.id, { api, changes });
    const manual = new Set(result.results.filter(step => step.manual).map(step => step.stepId));

    return [...runbook.steps]
      .filter(step => manual.has(step.id))
      .sort((a, b) => a.order - b.order)
      .map(step => step.description);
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

      // The decision layer is what the agent metrics describe: what it
      // decided, how sure it was, and how often a human still has to act.
      metrics.agentActions.inc({
        action: decision.action,
        level: AutonomyLevel[decision.level],
        outcome: decision.applyFix ? 'applied' : 'held_back',
      });
      metrics.agentConfidence.observe(decision.confidence.score / 100);
      if (!decision.applyFix) {
        metrics.manualInterventions.inc({ reason: manualReason(decision) });
      }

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
        const dir = await this.timeouts.execute(
          () => this.cloner.clone(consumer.repo, consumer.branch),
          {
            action: 'git_clone',
            component: 'repo_cloner',
            operationId: `clone-${consumer.repo}`,
          },
        );
        consumer.dir = dir;
        logger.info({ repo: consumer.repo }, 'Cloned consumer repository');

        consumer.callSites = await this.timeouts.execute(
          () =>
            state.config.api.protocol === 'graphql'
              ? this.graphqlScanner.findCallSites(dir, state.changes)
              : this.walker.findCallSites(dir, state.changes, consumer.language),
          {
            action: 'consumer_scan',
            component: 'scanner',
            operationId: `scan-${consumer.repo}`,
          },
        );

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

      // Replay protection: the same consumer, branch, target API and change
      // set is only fixed once. A replay reuses the cached fix instead of
      // paying the LLM again — the outcome is identical by construction.
      const key = this.idempotency.generateKey('consumer_fix', {
        repo: consumer.repo,
        branch: consumer.branch,
        spec: specIdentity(state.config),
        changes: state.changes.map(change => `${change.type}:${change.message}`).sort(),
      });

      const applyFixes = async (): Promise<ConsumerFix> => {
        const outcome = await this.timeouts.execute(
          () =>
            deps.fixer.applyFixes(
              consumer.callSites,
              state.config,
              changesToFix,
              state.schemaProvider,
            ),
          {
            action: 'consumer_fix',
            component: 'fixer',
            operationId: `fix-${consumer.repo}`,
          },
        );

        const fixedFiles: Record<string, string> = {};
        for (const [absolutePath, content] of Object.entries(outcome.fixedFiles)) {
          fixedFiles[toPosix(relative(consumer.dir as string, absolutePath))] = content;
        }

        let fixtureResults: TestFixResult[] = [];
        if (Object.keys(fixedFiles).length > 0) {
          // Test fixture remediation: update mocks/assertions for renamed
          // fields, merging the modified test files into the PR's fixed files.
          const fixtureRun = applyTestFixtureFixes(consumer.dir as string, changesToFix);
          for (const [absolutePath, content] of Object.entries(fixtureRun.fixedFiles)) {
            fixedFiles[toPosix(relative(consumer.dir as string, absolutePath))] = content;
          }
          fixtureResults = fixtureRun.results;
        }

        return {
          fixedFiles,
          manualInterventions: outcome.manualInterventions.length,
          fixtureResults,
        };
      };

      try {
        if (deps.dryRun) {
          await this.simulateConsumerFix(state, deps, consumer, changesToFix, applyFixes);
          continue;
        }

        const { result, isCached } = await this.idempotency.execute(
          key,
          'consumer_fix',
          applyFixes,
          { repo: consumer.repo, branch: consumer.branch },
        );

        consumer.fixedFiles = result.fixedFiles;
        consumer.manualInterventions = result.manualInterventions;
        consumer.fixtureResults = result.fixtureResults;

        if (isCached) {
          // The fix was already produced for this exact change set. Re-apply
          // the cached files so the validation sandbox still sees the fixed
          // code; the PR deduplicator decides about the pull request.
          consumer.replayed = true;
          this.writeFixedFiles(consumer.dir, result.fixedFiles);
          logger.info(
            { repo: consumer.repo, files: Object.keys(result.fixedFiles).length },
            'Replayed the cached fix (idempotency)',
          );
          continue;
        }

        // The fix lives in the clone from here on, so the validation sandbox
        // runs against the patched code instead of the original.
        this.writeFixedFiles(consumer.dir, consumer.fixedFiles);

        logger.info(
          {
            repo: consumer.repo,
            files: Object.keys(consumer.fixedFiles).length,
            manual: consumer.manualInterventions,
          },
          'Fixes applied',
        );

        if (consumer.fixtureResults.length > 0) {
          logger.info(
            { repo: consumer.repo, testFiles: consumer.fixtureResults.length },
            'Test fixtures updated to match the new API contract',
          );
        }
      } catch (error) {
        consumer.error = error instanceof Error ? error.message : String(error);
        logger.error({ repo: consumer.repo, error: consumer.error }, 'Consumer processing failed');
        errorsTotal.inc({ module: 'consumer' });
      }
    }
  }

  /**
   * Simulate the fix for one consumer: produce the fix, capture the state
   * before and after, and report what would have changed. Nothing is
   * delivered — the clone is discarded when the run ends.
   */
  private async simulateConsumerFix(
    state: RunState,
    deps: StepDependencies,
    consumer: ConsumerState,
    changesToFix: BreakingChange[],
    applyFixes: () => Promise<ConsumerFix>,
  ): Promise<void> {
    let proposed: Record<string, string> = {};
    let failure: string | undefined;

    // The snapshot is the state of every file the fixer may touch: the
    // content on disk before, and the content the fixer proposes after.
    const capture = (): Promise<StateSnapshot> => {
      const snapshot: Record<string, unknown> = {};
      for (const site of consumer.callSites) {
        const rel = toPosix(relative(consumer.dir as string, site.file));
        if (snapshot[rel] === undefined) {
          snapshot[rel] = hashContent(readFileSync(site.file, 'utf8'));
        }
      }
      for (const [rel, content] of Object.entries(proposed)) {
        snapshot[rel] = hashContent(content);
      }
      return Promise.resolve(snapshot);
    };

    const simulation = await this.dryRunManager.simulate(
      async () => {
        try {
          const result = await applyFixes();
          proposed = result.fixedFiles;
          consumer.fixedFiles = result.fixedFiles;
          consumer.manualInterventions = result.manualInterventions;
          consumer.fixtureResults = result.fixtureResults;
          this.writeFixedFiles(consumer.dir as string, result.fixedFiles);
          return result;
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
          throw error;
        }
      },
      `Simulate ${changesToFix.length} fix(es) on ${consumer.repo}`,
      { workflowId: state.runId, initiator: deps.initiator },
      capture,
    );

    state.dryRunResults.push(simulation);

    if (failure !== undefined) {
      consumer.error = failure;
      errorsTotal.inc({ module: 'consumer' });
    }

    logger.info(
      { repo: consumer.repo, impacts: simulation.impacts, risk: simulation.actions[0]?.risk },
      'Dry-run simulation complete',
    );
  }

  /** Write the patched files into the consumer clone. */
  private writeFixedFiles(dir: string, fixedFiles: Record<string, string>): void {
    for (const [relativePath, content] of Object.entries(fixedFiles)) {
      const absolutePath = join(dir, relativePath);
      const parent = dirname(absolutePath);
      if (!existsSync(parent)) {
        mkdirSync(parent, { recursive: true });
      }
      writeFileSync(absolutePath, content, 'utf8');
    }
  }

  /** What the dry run would have changed, for the run summary. */
  private summarizeDryRun(state: RunState): DryRunSummary {
    const changedFiles = new Set<string>();
    const warnings: string[] = [];
    let risk: DryRunSummary['risk'] = 'low';

    for (const simulation of state.dryRunResults) {
      for (const action of simulation.actions) {
        for (const key of Object.keys(action.before)) {
          if (action.before[key] !== action.after[key]) {
            changedFiles.add(key);
          }
        }
        if (riskRank(action.risk) > riskRank(risk)) {
          risk = action.risk;
        }
      }
      warnings.push(...simulation.warnings);
    }

    return {
      consumers: state.dryRunResults.length,
      changedFiles: [...changedFiles].sort(),
      risk,
      warnings: [...new Set(warnings)],
    };
  }

  /**
   * Run the consumer's validation pipeline inside the Warden sandbox. A
   * failure never blocks the PR — it only flips the verdict to MANUAL REVIEW
   * REQUIRED in the body.
   */
  private async validateStep(state: RunState, deps: StepDependencies): Promise<void> {
    // A dry run validates too: that is the point of the simulation - it
    // answers "would the consumer's own pipeline pass with this fix?".
    if (!deps.canOpenPrs && !deps.dryRun) {
      return;
    }

    for (const consumer of state.consumers) {
      if (consumer.error !== undefined || consumer.dir === undefined) {
        continue;
      }
      if (Object.keys(consumer.fixedFiles).length === 0) {
        continue;
      }
      consumer.validationResults = await this.timeouts.execute(
        () => this.runValidation(consumer.dir as string, state.config),
        {
          action: 'consumer_validation',
          component: 'validation',
          operationId: `validate-${consumer.repo}`,
        },
      );
    }
  }

  /** Open the deduplicated pull requests. */
  private async prStep(state: RunState, deps: StepDependencies): Promise<void> {
    if (!deps.canOpenPrs) {
      logger.info('PR skipped (disabled, dry-run, or missing token)');
      return;
    }

    // The executive layer of this run: how urgent it is and what it is worth.
    const executive = this.buildExecutiveSummary(state);
    state.executive = executive;

    for (const consumer of state.consumers) {
      if (consumer.error !== undefined || consumer.dir === undefined) {
        continue;
      }
      if (Object.keys(consumer.fixedFiles).length === 0) {
        continue;
      }

      // A repository is not flooded with pull requests: the cap is per
      // repository, so a runaway run cannot spam a consumer's backlog.
      const limit = this.rateLimiter.allow({
        key: consumer.repo,
        action: 'pr_create',
        limit: DEFAULT_RATE_LIMITS.githubPr,
      });
      if (!limit.allowed) {
        logger.warn(
          { repo: consumer.repo, resetIn: limit.resetIn },
          'PR creation rate limit reached for this repository',
        );
        consumer.error = 'PR creation skipped: rate limit reached for this repository';
        continue;
      }

      try {
        const ref = resolveRepo(consumer.repo, state.config.security, consumer.platform);
        if (ref) {
          const existing = await deps.deduper.findExistingPR(ref, '');
          if (existing.exists) {
            logger.info(
              { repo: consumer.repo, prUrl: existing.prUrl },
              'PR already open; skipping',
            );
            consumer.prOpened = true;
            consumer.prUrl = existing.prUrl;
            consumer.prNumber = existing.prNumber;
            await this.recordMigrationProposal(state, consumer, ref);
            continue;
          }
        }

        // Anything the gate held back is named explicitly in the PR body —
        // Ripplefix never drops a breaking change silently.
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
            checklist: state.checklist,
            migrationGraph: generateMigrationGraph({
              repo: consumer.repo,
              changes: state.prChanges.length > 0 ? state.prChanges : state.changes,
              callSites: consumer.callSites,
              fixedFiles: Object.keys(consumer.fixedFiles),
            }),
            executive,
          },
        );

        const result: PROpeningResult = await this.timeouts.execute(
          () =>
            deps.opener.createPR(
              consumer.dir as string,
              consumer.repo,
              consumer.branch,
              consumer.fixedFiles,
              state.changes,
              {
                platform: consumer.platform,
                labels: state.config.rules.pr_labels,
                reviewers: state.config.rules.default_reviewer
                  ? [state.config.rules.default_reviewer]
                  : undefined,
                prBody,
              },
            ),
          {
            action: 'consumer_pr',
            component: 'pr_opener',
            operationId: `pr-${consumer.repo}`,
          },
        );

        consumer.prOpened = true;
        consumer.prUrl = result.prUrl;
        consumer.prNumber = result.prNumber;
        consumer.prBranch = result.branchName;
        consumer.platform = ref?.platform ?? consumer.platform;

        // Record the migration intent while the call sites are known: the
        // verification after merge is a lookup by (repo, PR), not a rebuild.
        await this.recordMigrationProposal(state, consumer, ref);
      } catch (error) {
        consumer.error = error instanceof Error ? error.message : String(error);
        logger.error({ repo: consumer.repo, error: consumer.error }, 'Consumer processing failed');
        errorsTotal.inc({ module: 'consumer' });
      }
    }
  }

  /**
   * Record the migration intent for a pull request that was opened (or found
   * already open): the call-site fingerprints, the expected-absent set and the
   * estimate that feeds the migration funnel. Best-effort - a bookkeeping
   * failure never fails a run or hides the PR that was just opened.
   */
  private async recordMigrationProposal(
    state: RunState,
    consumer: ConsumerState,
    ref: RepoRef | undefined,
  ): Promise<void> {
    if (
      consumer.prNumber === undefined ||
      consumer.prUrl === undefined ||
      consumer.dir === undefined
    ) {
      return;
    }
    const assumptions = migrationTaxAssumptions(state.config.economics);
    const hours = assumptions.estimatedHoursPerFix;
    const cost = hours * assumptions.engineerHourlyCost;
    try {
      const outcome = await this.migrations.recordProposal({
        repo: consumer.repo,
        repoSlug: ref?.fullPath ?? consumer.repo,
        platform: consumer.platform ?? ref?.platform ?? 'github',
        language: consumer.language,
        protocol: state.config.api.protocol === 'graphql' ? 'graphql' : 'rest',
        prNumber: consumer.prNumber,
        prUrl: consumer.prUrl,
        branch: consumer.prBranch ?? consumer.branch,
        baseBranch: consumer.branch,
        repoRoot: consumer.dir,
        changes: state.prChanges.length > 0 ? state.prChanges : state.changes,
        callSites: consumer.callSites,
        fixedFiles: Object.keys(consumer.fixedFiles),
        apiName: state.config.api.name,
        estimatedHours: hours,
        estimatedCost: cost,
        currency: assumptions.currency,
        security: state.config.security,
        issueTracking: state.config.verification?.issue_tracking !== false,
      });
      logger.info(
        {
          repo: consumer.repo,
          migrationId: outcome.migrationId,
          created: outcome.created,
          proposed: outcome.proposed,
          issueUrl: outcome.issueUrl,
        },
        'Migration intent recorded',
      );
    } catch (error) {
      logger.warn(
        {
          repo: consumer.repo,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not record the migration intent; the PR stands but will not be tracked',
      );
    }
  }

  // ──────────────────────────────────────────────
  // VALIDATION SANDBOX
  // ──────────────────────────────────────────────

  /**
   * Run the consumer's validation pipeline (install → type-check → test →
   * build) inside the Warden sandbox. Steps come from ripplefix.yaml
   * `validation.steps`, falling back to sensible defaults; an empty/disabled
   * config or a sandbox crash never blocks the PR.
   */
  private async runValidation(
    repoDir: string,
    config: RipplefixConfig,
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

  /**
   * The executive layer of a run: the migration risk score and the estimated
   * engineering time the run avoids.
   *
   * Every input is measured - the repositories and call sites the scanner
   * found, the changes the gate delivered, the work left for a human and the
   * fixer's confidence. Inputs Ripplefix does not have are listed as "not
   * factored" instead of counting as zero.
   */
  private buildExecutiveSummary(state: RunState): ExecutiveSummary {
    const assumptions = migrationTaxAssumptions(state.config.economics);
    const delivered = state.prChanges.length > 0 ? state.prChanges : state.changes;
    const affected = state.consumers.filter(consumer => consumer.callSites.length > 0);
    const callSites = state.consumers.reduce(
      (total, consumer) => total + consumer.callSites.length,
      0,
    );
    const manualInterventions =
      state.consumers.reduce((total, consumer) => total + consumer.manualInterventions, 0) +
      state.decisions.filter(decision => !decision.applyFix).length;
    const meanConfidence =
      delivered.length > 0
        ? delivered.reduce((total, change) => total + change.confidence, 0) / delivered.length
        : 100;
    const validationFailed = state.consumers.some(consumer =>
      consumer.validationResults.some(result => !result.success && result.required),
    );
    const repositories = state.consumers.filter(
      consumer => consumer.error === undefined && Object.keys(consumer.fixedFiles).length > 0,
    ).length;

    return {
      risk: computeMigrationRiskScore({
        affectedRepositories: affected.length,
        callSites,
        breakingChanges: delivered.filter(change => change.severity === 'breaking').length,
        riskyChanges: delivered.filter(change => change.severity === 'risky').length,
        manualInterventions,
        meanConfidence,
        validationFailed,
      }),
      tax: estimateMigrationTax(repositories, assumptions),
    };
  }

  /**
   * Publish the executive layer as metrics. The risk score is a gauge per
   * affected consumer repository; the migration funnel counters live in
   * MigrationService and move only on real lifecycle events (a PR opening,
   * merging, and a re-scan confirming the fix), never per scan.
   */
  private recordExecutiveMetrics(executive: ExecutiveSummary, state: RunState): void {
    for (const consumer of state.consumers) {
      const affected = consumer.callSites.length > 0 || Object.keys(consumer.fixedFiles).length > 0;
      if (!affected) {
        continue;
      }
      const slug =
        resolveRepo(consumer.repo, state.config.security, consumer.platform)?.fullPath ??
        consumer.repo;
      migrationRiskScore.set({ repo: slug }, executive.risk.score);
    }
  }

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
            branch: consumer.branch ?? `ripplefix/auto-fix-${Date.now()}`,
            status: 'open',
            created_at: run.timestamp,
            changes: '[]',
            platform: consumer.platform ?? 'github',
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

function toPosix(value: string): string {
  return value.split('\\').join('/');
}
