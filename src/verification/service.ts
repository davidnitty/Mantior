import type { BreakingChange } from '../diff/engine';
import { GraphQLClientScanner } from '../graphql/scanner';
import { logger } from '../logger';
import {
  migrationFunnelCount,
  migrationFunnelHours,
  migrationTaxCost,
  migrationTaxHours,
  verificationLastSuccess,
  verificationObservationHealth,
} from '../metrics';
import type { PlatformClient, PlatformKind, RepoRef } from '../platforms/platform';
import {
  createPlatformClient,
  resolveRepo,
  type PlatformCredentialSources,
} from '../platforms/registry';
import { ASTWalker, type CallSite } from '../scanner/ast-walker';
import { RepoCloner } from '../scanner/repo-cloner';
import type {
  InsertMigrationSite,
  RipplefixDatabase,
  MigrationPatch,
  MigrationProtocol,
  MigrationRecord,
  MigrationSiteRecord,
  ObservationHealth,
} from '../state/database';

import { changeIdentity, fingerprintCallSite } from './fingerprint';
import {
  migrationIssueBody,
  migrationIssueTitle,
  verificationComment,
  type IssueSite,
} from './issue-content';
import {
  CLOSED_MIGRATION_STATES,
  canTransitionCallSite,
  deriveMigrationState,
  type CallSiteState,
  type MigrationState,
} from './state';
import { evaluateHead, evaluateMerge } from './verifier';

/**
 * The closed-loop verification service.
 *
 * It records the migration intent when a PR opens, re-scans the merged commit
 * when the PR merges, and re-checks HEAD on demand. Verification is strictly
 * read-only: it clones into a temp directory, scans, updates the database and
 * the tracking Issue, and deletes the clone. It never edits code and never
 * opens pull requests.
 */

/** What the service needs; every collaborator can be replaced in tests. */
export interface MigrationServiceDependencies {
  db: RipplefixDatabase;
  cloner?: Pick<RepoCloner, 'clone' | 'cloneAt' | 'cleanup' | 'headSha'>;
  walker?: Pick<ASTWalker, 'findCallSites'>;
  graphqlScanner?: Pick<GraphQLClientScanner, 'findCallSites'>;
  /** How a platform client is built for Issue sync and authenticated clones. */
  clientFor?: (ref: RepoRef, security: PlatformCredentialSources) => PlatformClient;
  /** Clock, injectable so timestamps are deterministic in tests. */
  now?: () => Date;
}

export interface RecordProposalInput {
  /** The consumer repository URL as written in ripplefix.yaml. */
  repo: string;
  /** The normalized slug (owner/repo) used to match webhooks. */
  repoSlug: string;
  platform: PlatformKind;
  language: string;
  protocol: MigrationProtocol;
  prNumber: number;
  prUrl: string;
  branch: string;
  baseBranch: string;
  /** Root of the checkout the scanner ran on, used to relativize call-site paths. */
  repoRoot: string;
  changes: readonly BreakingChange[];
  callSites: readonly CallSite[];
  /** Repo-relative POSIX paths of the files the PR changed. */
  fixedFiles: readonly string[];
  apiName: string;
  estimatedHours: number;
  estimatedCost: number;
  currency: string;
  security?: PlatformCredentialSources;
  /** Open a tracking Issue on the consumer repository (default true). */
  issueTracking?: boolean;
}

export interface RecordProposalResult {
  migrationId: number;
  created: boolean;
  sites: number;
  proposed: number;
  issueUrl?: string;
}

export interface SiteSummary {
  fingerprint: string;
  filePath: string;
  target: string;
  line?: number;
  state: CallSiteState;
  detail?: string;
}

export interface VerificationReport {
  migrationId: number;
  repoSlug: string;
  prNumber: number;
  state: MigrationState;
  /** The commit that was checked (merge SHA or HEAD). */
  sha?: string;
  verified: number;
  partial: number;
  regression: number;
  unverifiable: number;
  proposed: number;
  detected: number;
  abandoned: number;
  /** Call sites that are not verified: partial, regression or unverifiable. */
  remaining: SiteSummary[];
  issueUrl?: string;
  detail?: string;
  /** How recently Ripplefix could observe the code - separate from the state. */
  observationHealth: ObservationHealth;
  consecutiveFailures: number;
  lastSuccessfulScanAt?: string;
}

export interface HeadVerificationResult {
  repoSlug: string;
  sha?: string;
  migrations: VerificationReport[];
}

interface SiteOutcomeDetail {
  fingerprint: string;
  state: CallSiteState;
  detail?: string;
}

/** The metric label of a migration state: merged_unverified is the merged stage. */
function gaugeState(state: MigrationState): string {
  return state === 'merged_unverified' ? 'merged' : state;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A failed observation is either definitive access loss or a transient blip. */
export type FailureKind = 'access_lost' | 'transient';

/** Consecutive failures at which observation health becomes `stale`. */
export const STALE_AFTER_FAILURES = 2;
/** Consecutive failures at which observation health becomes `unreachable`. */
export const UNREACHABLE_AFTER_FAILURES = 5;

const ACCESS_LOST_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * Message shapes of definitive access loss from git and the platform APIs.
 * simple-git errors carry no HTTP status, so a clone failure arrives as
 * `fatal: unable to access '…': The requested URL returned error: 403`.
 */
const ACCESS_LOST_PATTERNS: readonly RegExp[] = [
  /returned error:\s*(401|403|404)\b/i,
  /\b(401\s+Unauthorized|403\s+Forbidden|404\s+Not Found)\b/i,
  /\brepository(?: .+)? not found\b/i,
  /\bauthentication failed\b/i,
  /\binvalid username or password\b/i,
  /\bcould not read (?:Username|Password)\b/i,
  /\bterminal prompts disabled\b/i,
  /\bpermission to .+ denied\b/i,
  /\bpermission denied \(publickey\b/i,
  /\baccess denied\b/i,
  /\bnot authorized\b/i,
  /\bbad credentials\b/i,
  /\bresource not accessible by integration\b/i,
  /\bproject you were looking for could not be found\b/i,
];

function errorStatus(error: unknown): number | undefined {
  const candidate = error as
    { status?: unknown; statusCode?: unknown; response?: { status?: unknown } } | null | undefined;
  const status = candidate?.status ?? candidate?.statusCode ?? candidate?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * 401/403/404 is definitive: access was revoked, the repository is gone, or
 * it was never readable - that is new information about the code. A 403 that
 * is a primary or secondary rate limit is the exception: throttling says
 * nothing about access. Everything else (5xx, 429, timeouts, socket resets,
 * git lock contention, a crashed scanner) says nothing about the code; it is
 * only a failure to look.
 */
const RATE_LIMIT_PATTERN = /\brate limit\b/i;

export function classifyFailure(error: unknown): FailureKind {
  const message = errorMessage(error);
  // GitHub answers primary and secondary rate limits with 403 as well as 429.
  // A throttled request says nothing about access or the code: it is transient.
  if (RATE_LIMIT_PATTERN.test(message)) {
    return 'transient';
  }
  const status = errorStatus(error);
  if (status !== undefined) {
    return ACCESS_LOST_STATUSES.has(status) ? 'access_lost' : 'transient';
  }
  return ACCESS_LOST_PATTERNS.some(pattern => pattern.test(message)) ? 'access_lost' : 'transient';
}

/** Observation health after N consecutive failed observation attempts. */
export function healthAfterFailures(failures: number): ObservationHealth {
  if (failures >= UNREACHABLE_AFTER_FAILURES) {
    return 'unreachable';
  }
  if (failures >= STALE_AFTER_FAILURES) {
    return 'stale';
  }
  return 'fresh';
}

function parseChanges(json: string): BreakingChange[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as BreakingChange[]) : [];
  } catch {
    return [];
  }
}

/** Derive the aggregate state; a migration with nothing to verify is unverifiable, not proposed. */
function deriveOrUnverifiable(sites: readonly MigrationSiteRecord[]): MigrationState {
  const derived = deriveMigrationState(sites.map(site => site.state));
  return derived === 'proposed' ? 'unverifiable' : derived;
}

function issueSites(sites: readonly MigrationSiteRecord[]): IssueSite[] {
  return sites.map(site => ({
    filePath: site.file_path,
    target: site.target,
    line: site.line,
    state: site.state,
    detail: site.detail,
  }));
}

function siteSummary(site: MigrationSiteRecord): SiteSummary {
  return {
    fingerprint: site.fingerprint,
    filePath: site.file_path,
    target: site.target,
    line: site.line,
    state: site.state,
    detail: site.detail,
  };
}

function issueWriteHint(error: unknown): { hint?: string } {
  return classifyFailure(error) === 'access_lost'
    ? {
        hint: 'the platform token or App may lack issue write permission (GitHub App: issues: write)',
      }
    : {};
}

const CHECKABLE_AT_HEAD: ReadonlySet<CallSiteState> = new Set<CallSiteState>([
  'merged_unverified',
  'verified',
  'partial',
  'regression',
  'unverifiable',
]);

const MERGE_CANDIDATE_STATES: ReadonlySet<CallSiteState> = new Set<CallSiteState>([
  'proposed',
  'merged_unverified',
  'partial',
  'unverifiable',
]);

const HEAD_RECHECK_STATES: readonly MigrationState[] = [
  'merged_unverified',
  'verified',
  'partial',
  'regression',
  'unverifiable',
];

export class MigrationService {
  private readonly db: RipplefixDatabase;
  private readonly cloner: Pick<RepoCloner, 'clone' | 'cloneAt' | 'cleanup' | 'headSha'>;
  private readonly walker: Pick<ASTWalker, 'findCallSites'>;
  private readonly graphqlScanner: Pick<GraphQLClientScanner, 'findCallSites'>;
  private readonly clientFor: (ref: RepoRef, security: PlatformCredentialSources) => PlatformClient;
  private readonly now: () => Date;

  constructor(deps: MigrationServiceDependencies) {
    this.db = deps.db;
    this.cloner = deps.cloner ?? new RepoCloner();
    this.walker = deps.walker ?? new ASTWalker();
    this.graphqlScanner = deps.graphqlScanner ?? new GraphQLClientScanner();
    this.clientFor = deps.clientFor ?? createPlatformClient;
    this.now = deps.now ?? (() => new Date());
  }

  // ──────────────────────────────────────────────
  // PROPOSAL: record the migration intent at PR creation
  // ──────────────────────────────────────────────

  async recordProposal(input: RecordProposalInput): Promise<RecordProposalResult> {
    const timestamp = this.now().toISOString();
    const fixed = new Set(
      input.fixedFiles.map(file => (file.startsWith('./') ? file.slice(2) : file)),
    );
    const delivered = new Set(input.changes.map(change => changeIdentity(change)));

    // One row per fingerprint. A call site is "proposed" only when the PR
    // changed its file AND carries the breaking change the site was found
    // for: a file edited for change A must not turn a site of the gated-out
    // change B into an "expected absent" claim, because the merge re-scan
    // only searches for the changes the PR carries. Everything else was seen
    // by the scanner but never claimed to be gone.
    const byFingerprint = new Map<string, InsertMigrationSite>();
    for (const site of input.callSites) {
      const { fingerprint, identity } = fingerprintCallSite({
        repo: input.repoSlug,
        repoRoot: input.repoRoot,
        site,
      });
      const state: CallSiteState =
        fixed.has(identity.filePath) && delivered.has(changeIdentity(site.change))
          ? 'proposed'
          : 'detected';
      const existing = byFingerprint.get(fingerprint);
      if (existing) {
        if (state === 'proposed') {
          existing.state = 'proposed';
        }
        if (existing.line === undefined && site.line !== undefined) {
          existing.line = site.line;
        }
        continue;
      }
      byFingerprint.set(fingerprint, {
        fingerprint,
        repo: input.repoSlug,
        file_path: identity.filePath,
        kind: identity.kind,
        target: identity.target,
        enclosing_symbol: identity.enclosingSymbol,
        line: site.line,
        state,
        updated_at: timestamp,
      });
    }

    const sites = [...byFingerprint.values()];
    const proposedSites = sites.filter(site => site.state === 'proposed');
    const { id, created } = this.db.recordMigration(
      {
        repo: input.repo,
        repo_slug: input.repoSlug,
        platform: input.platform,
        language: input.language,
        protocol: input.protocol,
        pr_number: input.prNumber,
        pr_url: input.prUrl,
        branch: input.branch,
        base_branch: input.baseBranch,
        changes: JSON.stringify(input.changes),
        state: 'proposed',
        estimated_hours: input.estimatedHours,
        estimated_cost: input.estimatedCost,
        currency: input.currency,
        created_at: timestamp,
        updated_at: timestamp,
      },
      sites,
    );

    if (!created) {
      const existing = this.db.getMigration(id);
      return {
        migrationId: id,
        created: false,
        sites: sites.length,
        proposed: proposedSites.length,
        issueUrl: existing?.issue_url,
      };
    }

    migrationTaxHours.inc({ state: 'proposed' }, input.estimatedHours);
    migrationTaxCost.inc({ state: 'proposed', currency: input.currency }, input.estimatedCost);
    this.refreshFunnelMetrics();

    let issueUrl: string | undefined;
    if (input.issueTracking !== false && proposedSites.length > 0) {
      issueUrl = await this.openIssue(input, id, proposedSites);
    }

    return {
      migrationId: id,
      created: true,
      sites: sites.length,
      proposed: proposedSites.length,
      issueUrl,
    };
  }

  /** Open (or reuse) the tracking Issue. Best-effort: a failure never breaks a run. */
  private async openIssue(
    input: RecordProposalInput,
    migrationId: number,
    sites: readonly InsertMigrationSite[],
  ): Promise<string | undefined> {
    const security = input.security ?? {};
    try {
      const ref = resolveRepo(input.repo, security, input.platform);
      if (ref === undefined) {
        return undefined;
      }
      const client = this.clientFor(ref, security);
      if (client.createIssue === undefined) {
        return undefined;
      }
      const timestamp = this.now().toISOString();
      const fingerprints = sites.map(site => site.fingerprint);

      // Fingerprint-keyed Issue dedup: when an active migration of the same
      // repository already tracks any of these call sites, link to its Issue
      // instead of opening a second one.
      const shared = this.findSharedIssue(input.repoSlug, fingerprints, migrationId);
      if (shared !== undefined) {
        this.db.updateMigration(migrationId, {
          issue_number: shared.issue_number ?? null,
          issue_url: shared.issue_url ?? null,
          updated_at: timestamp,
        });
        if (shared.issue_number !== undefined && client.commentOnIssue !== undefined) {
          try {
            await client.commentOnIssue(
              ref,
              shared.issue_number,
              'Ripplefix opened another migration pull request for ' +
                String(fingerprints.length) +
                ' overlapping call site(s): ' +
                input.prUrl,
            );
          } catch (error) {
            logger.warn(
              { repo: input.repoSlug, issue: shared.issue_number, error: errorMessage(error) },
              'Could not comment on the shared migration Issue',
            );
          }
        }
        return shared.issue_url;
      }

      const issue = await client.createIssue({
        ref,
        title: migrationIssueTitle(input.apiName, sites.length),
        body: migrationIssueBody({
          apiName: input.apiName,
          prUrl: input.prUrl,
          changes: input.changes,
          sites: sites.map(site => ({
            filePath: site.file_path,
            target: site.target,
            line: site.line,
            state: site.state,
          })),
        }),
      });
      this.db.updateMigration(migrationId, {
        issue_number: issue.number,
        issue_url: issue.url,
        updated_at: timestamp,
      });
      return issue.url;
    } catch (error) {
      logger.warn(
        {
          repo: input.repoSlug,
          prNumber: input.prNumber,
          error: errorMessage(error),
          ...issueWriteHint(error),
        },
        'Could not open the migration tracking Issue; the lifecycle stays in the database',
      );
      return undefined;
    }
  }

  private findSharedIssue(
    repoSlug: string,
    fingerprints: readonly string[],
    excludeId: number,
  ): MigrationRecord | undefined {
    const wanted = new Set(fingerprints);
    const active = this.db.listMigrations({
      repoSlug,
      states: ['proposed', 'merged_unverified', 'partial', 'regression', 'unverifiable'],
    });
    for (const migration of active) {
      if (
        migration.id === excludeId ||
        migration.issue_number === undefined ||
        migration.issue_url === undefined
      ) {
        continue;
      }
      const overlap = this.db
        .getMigrationSites(migration.id)
        .some(site => wanted.has(site.fingerprint));
      if (overlap) {
        return migration;
      }
    }
    return undefined;
  }

  // ──────────────────────────────────────────────
  // MERGE VERIFICATION: did the fix land correctly?
  // ──────────────────────────────────────────────

  /**
   * Re-scan the merge commit and verify every proposed call site is gone.
   *
   * The merge commit is fetched by SHA; a failure to clone or scan marks the
   * migration unverifiable - never verified, and never falling back to the
   * default branch, because verifying the wrong tree is worse than not
   * verifying at all.
   */
  async verifyMerged(
    repoSlug: string,
    prNumber: number,
    mergeSha?: string,
    security: PlatformCredentialSources = {},
  ): Promise<VerificationReport | undefined> {
    const migration = this.db.getMigrationByPr(repoSlug, prNumber);
    if (migration === undefined) {
      return undefined;
    }
    let sites = this.db.getMigrationSites(migration.id);
    if (migration.state === 'abandoned') {
      return this.buildReport(migration, sites, mergeSha);
    }

    const timestamp = this.now().toISOString();
    const { url, ref, client } = this.resolveClone(migration, security);

    let base = migration;
    let sha = mergeSha;
    let lookupError: unknown;
    if (sha === undefined && ref !== undefined && client !== undefined) {
      try {
        const info = await client.getPullRequest(ref, prNumber);
        sha = info.mergeSha ?? info.headSha;
      } catch (error) {
        lookupError = error;
        logger.warn(
          { repoSlug, prNumber, error: errorMessage(error) },
          'Could not look up the merge commit of the pull request',
        );
      }
    }

    // The merged stage is attained the first time Ripplefix observes the merge.
    const mergedAt = migration.merged_at ?? timestamp;
    let previousState = migration.state;
    if (migration.merged_at === undefined) {
      migrationTaxHours.inc({ state: 'merged' }, migration.estimated_hours);
      migrationTaxCost.inc(
        { state: 'merged', currency: migration.currency },
        migration.estimated_cost,
      );
      // Persist the intermediate state before the re-scan: a crash or
      // timeout mid-verification leaves the migration truthfully at
      // merged_unverified (shown as the `merged` funnel label), never
      // silently at proposed. A migration that already moved past proposed
      // (a retry) is not downgraded.
      if (previousState === 'proposed') {
        this.db.updateMigration(migration.id, {
          state: 'merged_unverified',
          merged_at: mergedAt,
          updated_at: timestamp,
          ...(sha !== undefined ? { merge_sha: sha, last_checked_sha: sha } : {}),
        });
        previousState = 'merged_unverified';
        base = {
          ...migration,
          state: 'merged_unverified',
          merged_at: mergedAt,
          updated_at: timestamp,
          ...(sha !== undefined ? { merge_sha: sha, last_checked_sha: sha } : {}),
        };
        sites = this.applyOutcomes(
          sites,
          sites
            .filter(site => site.state === 'proposed')
            .map(site => ({
              fingerprint: site.fingerprint,
              state: 'merged_unverified' as CallSiteState,
            })),
          timestamp,
        );
        this.refreshFunnelMetrics();
      }
    }

    const candidates = sites.filter(site => MERGE_CANDIDATE_STATES.has(site.state));

    if (candidates.length === 0) {
      // Nothing was proposed (or everything is already settled): re-derive
      // from the stored sites rather than inventing a verified result.
      const nextState = deriveOrUnverifiable(sites);
      const detail =
        nextState === 'unverifiable'
          ? 'no proposed call sites were recorded for this migration'
          : undefined;
      return this.finalize(base, sites, ref, client, {
        state: nextState,
        sha,
        mergeSha: sha,
        mergedAt,
        detail,
        timestamp,
        previousState,
      });
    }

    if (sha === undefined) {
      // No merge commit to look at. Only definitive access loss is new
      // information about the code; a failed lookup or an API blip means we
      // simply could not look, so the migration stays merged_unverified and
      // only observation health degrades.
      const kind = lookupError === undefined ? 'transient' : classifyFailure(lookupError);
      const failed = this.recordFailure(base, kind);
      if (kind === 'transient') {
        this.refreshFunnelMetrics();
        return this.buildReport(failed, sites, sha);
      }
      sites = this.applyOutcomes(
        sites,
        candidates.map(site => ({
          fingerprint: site.fingerprint,
          state: 'unverifiable' as CallSiteState,
          detail: 'merge commit SHA unavailable',
        })),
        timestamp,
      );
      return this.finalize(failed, sites, ref, client, {
        state: deriveOrUnverifiable(sites),
        mergedAt,
        detail: 'the merge commit SHA is unavailable',
        timestamp,
        previousState,
      });
    }

    let dir: string | undefined;
    let present: Set<string> | undefined;
    let scanError: unknown;
    try {
      dir = await this.cloner.cloneAt(url, sha);
      const found = await this.scanRepo(dir, base);
      present = new Set(
        found.map(
          site =>
            fingerprintCallSite({ repo: base.repo_slug, repoRoot: dir as string, site })
              .fingerprint,
        ),
      );
    } catch (error) {
      scanError = error;
      logger.warn(
        { repoSlug, prNumber, sha, error: errorMessage(error) },
        'Merge verification could not re-scan the merged commit',
      );
    } finally {
      if (dir !== undefined) {
        await this.cloner.cleanup(dir).catch(() => undefined);
      }
    }

    if (present === undefined) {
      // A transient failure says nothing about the code: do not demote the
      // migration and do not touch the tracking Issue. Only a successful scan,
      // or definitive access loss, may change what Ripplefix claims to know.
      const kind = classifyFailure(scanError);
      const failed = this.recordFailure(base, kind);
      if (kind === 'transient') {
        this.refreshFunnelMetrics();
        return this.buildReport(failed, sites, sha);
      }
      sites = this.applyOutcomes(
        sites,
        candidates.map(site => ({
          fingerprint: site.fingerprint,
          state: 'unverifiable' as CallSiteState,
          detail: 're-scan of the merged commit failed',
        })),
        timestamp,
      );
      return this.finalize(failed, sites, ref, client, {
        state: deriveOrUnverifiable(sites),
        mergeSha: sha,
        mergedAt,
        detail: 'the merged commit could not be re-scanned',
        timestamp,
        previousState,
      });
    }

    const outcomes = evaluateMerge(candidates, present);
    sites = this.applyOutcomes(
      sites,
      outcomes.map(outcome => ({
        fingerprint: outcome.fingerprint,
        state: outcome.state,
        detail: outcome.state === 'partial' ? 'still present at the merge commit' : undefined,
      })),
      timestamp,
    );
    const nextState = deriveOrUnverifiable(sites);
    let detail: string | undefined;
    if (nextState === 'partial') {
      const notVerified = sites.filter(
        site => site.state === 'partial' || site.state === 'unverifiable',
      ).length;
      detail =
        String(notVerified) +
        ' of ' +
        String(candidates.length) +
        ' proposed call site(s) are still present at the merge commit';
    }
    return this.finalize(base, sites, ref, client, {
      state: nextState,
      sha,
      mergeSha: sha,
      mergedAt,
      detail,
      timestamp,
      previousState,
      observed: true,
    });
  }

  // ──────────────────────────────────────────────
  // HEAD RE-CHECK: is this consumer still clean today?
  // ──────────────────────────────────────────────

  /**
   * Re-scan the default branch and update every settled migration of one
   * repository: a verified site that reappears is a regression, and a partial
   * or unverifiable site that is gone is promoted to verified.
   */
  async verifyHead(
    repoSlug: string,
    security: PlatformCredentialSources = {},
  ): Promise<HeadVerificationResult> {
    const migrations = this.db.listMigrations({ repoSlug, states: HEAD_RECHECK_STATES });
    if (migrations.length === 0) {
      return { repoSlug, migrations: [] };
    }

    const timestamp = this.now().toISOString();
    const first = migrations[0];
    const { url, ref, client } = this.resolveClone(first, security);

    let dir: string | undefined;
    let headSha: string | undefined;
    let cloneFailure: { error: unknown } | undefined;
    try {
      dir = await this.cloner.clone(url);
      headSha = await this.cloner.headSha(dir);
    } catch (error) {
      cloneFailure = { error };
      logger.warn(
        { repoSlug, error: errorMessage(error) },
        'HEAD verification could not clone the repository',
      );
      if (dir !== undefined) {
        await this.cloner.cleanup(dir).catch(() => undefined);
        dir = undefined;
      }
    }

    const reports: VerificationReport[] = [];
    try {
      for (const migration of migrations) {
        reports.push(
          await this.verifyOneAtHead(migration, dir, headSha, cloneFailure, ref, client, timestamp),
        );
      }
    } finally {
      if (dir !== undefined) {
        await this.cloner.cleanup(dir).catch(() => undefined);
      }
    }
    this.refreshFunnelMetrics();
    return { repoSlug, sha: headSha, migrations: reports };
  }

  private async verifyOneAtHead(
    migration: MigrationRecord,
    dir: string | undefined,
    headSha: string | undefined,
    cloneFailure: { error: unknown } | undefined,
    ref: RepoRef | undefined,
    client: PlatformClient | undefined,
    timestamp: string,
  ): Promise<VerificationReport> {
    const current = this.db.getMigration(migration.id) ?? migration;
    const sites = this.db.getMigrationSites(current.id);
    const checkable = sites.filter(site => CHECKABLE_AT_HEAD.has(site.state));
    if (checkable.length === 0) {
      return this.buildReport(current, sites, headSha);
    }

    if (dir === undefined || cloneFailure !== undefined) {
      const kind = classifyFailure(cloneFailure?.error);
      if (kind === 'transient') {
        // Could not look: health only. The migration keeps its state and the
        // tracking Issue is untouched - no false reopen on a GitHub blip.
        return this.buildReport(this.recordFailure(current, kind), sites, headSha);
      }
      // Access revoked or repository gone: silence is not success. The
      // migration becomes unverifiable instead of staying advertised clean.
      const failed = this.recordFailure(current, kind);
      const updated = this.applyOutcomes(
        sites,
        checkable.map(site => ({
          fingerprint: site.fingerprint,
          state: 'unverifiable' as CallSiteState,
          detail: 'HEAD re-check could not clone the repository',
        })),
        timestamp,
      );
      return this.finalize(failed, updated, ref, client, {
        state: deriveOrUnverifiable(updated),
        detail: 'the repository could not be cloned for a HEAD re-check',
        timestamp,
        previousState: current.state,
      });
    }

    let present: Set<string>;
    try {
      const found = await this.scanRepo(dir, current);
      present = new Set(
        found.map(
          site => fingerprintCallSite({ repo: current.repo_slug, repoRoot: dir, site }).fingerprint,
        ),
      );
    } catch (error) {
      logger.warn(
        { repoSlug: current.repo_slug, error: errorMessage(error) },
        'HEAD re-scan failed',
      );
      const kind = classifyFailure(error);
      if (kind === 'transient') {
        return this.buildReport(this.recordFailure(current, kind), sites, headSha);
      }
      const failed = this.recordFailure(current, kind);
      const updated = this.applyOutcomes(
        sites,
        checkable.map(site => ({
          fingerprint: site.fingerprint,
          state: 'unverifiable' as CallSiteState,
          detail: 'HEAD re-scan failed',
        })),
        timestamp,
      );
      return this.finalize(failed, updated, ref, client, {
        state: deriveOrUnverifiable(updated),
        sha: headSha,
        detail: 'the HEAD re-scan failed',
        timestamp,
        previousState: current.state,
      });
    }

    const outcomes = evaluateHead(checkable, present);
    const updated = this.applyOutcomes(
      sites,
      outcomes.map(outcome => ({
        fingerprint: outcome.fingerprint,
        state: outcome.state,
        detail:
          outcome.state === 'regression'
            ? 'reappeared at HEAD'
            : outcome.state === 'partial'
              ? 'still present at HEAD'
              : undefined,
      })),
      timestamp,
    );
    const nextState = deriveOrUnverifiable(updated);
    let detail: string | undefined;
    if (nextState === 'regression') {
      const regressed = updated.filter(site => site.state === 'regression').length;
      detail = String(regressed) + ' verified call site(s) reappeared at HEAD';
    } else if (nextState === 'partial') {
      const remaining = updated.filter(
        site => site.state === 'partial' || site.state === 'unverifiable',
      ).length;
      detail = String(remaining) + ' call site(s) are not verified at HEAD';
    }
    return this.finalize(current, updated, ref, client, {
      state: nextState,
      sha: headSha,
      detail,
      timestamp,
      previousState: current.state,
      observed: true,
    });
  }

  // ──────────────────────────────────────────────
  // ABANDONED: the PR was closed without merging
  // ──────────────────────────────────────────────

  async abandon(
    repoSlug: string,
    prNumber: number,
    security: PlatformCredentialSources = {},
  ): Promise<VerificationReport | undefined> {
    const migration = this.db.getMigrationByPr(repoSlug, prNumber);
    if (migration === undefined) {
      return undefined;
    }
    const sites = this.db.getMigrationSites(migration.id);
    if (migration.state !== 'proposed') {
      return this.buildReport(migration, sites);
    }

    const timestamp = this.now().toISOString();
    const { ref, client } = this.resolveClone(migration, security);
    const updated = this.applyOutcomes(
      sites,
      sites
        .filter(site => canTransitionCallSite(site.state, 'abandoned'))
        .map(site => ({
          fingerprint: site.fingerprint,
          state: 'abandoned' as CallSiteState,
          detail: 'the pull request was closed without merging',
        })),
      timestamp,
    );
    const report = await this.finalize(migration, updated, ref, client, {
      state: 'abandoned',
      detail: 'the pull request was closed without merging',
      timestamp,
      previousState: migration.state,
    });
    return report;
  }

  // ──────────────────────────────────────────────
  // SHARED
  // ──────────────────────────────────────────────

  /** Re-scan a checkout with the protocol's scanner. */
  private scanRepo(dir: string, migration: MigrationRecord): Promise<CallSite[]> {
    const changes = parseChanges(migration.changes);
    return migration.protocol === 'graphql'
      ? this.graphqlScanner.findCallSites(dir, changes)
      : this.walker.findCallSites(dir, changes, migration.language);
  }

  /**
   * Resolve the clone URL and the platform client for a migration. Without a
   * usable credential the plain repository URL is used, which still works for
   * public repositories; Issue sync is simply skipped in that case.
   */
  private resolveClone(
    migration: MigrationRecord,
    security: PlatformCredentialSources,
  ): { url: string; ref?: RepoRef; client?: PlatformClient } {
    const ref = resolveRepo(migration.repo, security, migration.platform);
    if (ref === undefined) {
      return { url: migration.repo };
    }
    try {
      const client = this.clientFor(ref, security);
      return { url: client.authenticatedRemoteUrl(ref, ref.owner), ref, client };
    } catch {
      return { url: migration.repo, ref };
    }
  }

  /** Persist per-site outcomes and return the updated in-memory rows. */
  private applyOutcomes(
    sites: readonly MigrationSiteRecord[],
    outcomes: readonly SiteOutcomeDetail[],
    timestamp: string,
  ): MigrationSiteRecord[] {
    const byFingerprint = new Map(outcomes.map(outcome => [outcome.fingerprint, outcome]));
    return sites.map(site => {
      const outcome = byFingerprint.get(site.fingerprint);
      if (outcome === undefined) {
        return site;
      }
      const firstVerify = outcome.state === 'verified' && site.verified_at === undefined;
      const verifiedAt = firstVerify ? timestamp : site.verified_at;
      this.db.updateMigrationSite(site.id, {
        state: outcome.state,
        detail: outcome.detail ?? null,
        updated_at: timestamp,
        ...(firstVerify ? { verified_at: timestamp } : {}),
      });
      return {
        ...site,
        state: outcome.state,
        detail: outcome.detail,
        updated_at: timestamp,
        verified_at: verifiedAt,
      };
    });
  }

  /**
   * Record a failed observation attempt without touching what we know about
   * the code: the migration state, its call sites, last_checked_sha and the
   * tracking Issue all stay as they were. Only observation health degrades.
   *
   * Definitive access loss marks the migration unreachable at once; a
   * transient failure escalates fresh -> stale (2) -> unreachable (5).
   */
  private recordFailure(migration: MigrationRecord, kind: FailureKind): MigrationRecord {
    const consecutiveFailures = migration.consecutive_failures + 1;
    const observationHealth: ObservationHealth =
      kind === 'access_lost' ? 'unreachable' : healthAfterFailures(consecutiveFailures);
    this.db.updateMigration(migration.id, {
      consecutive_failures: consecutiveFailures,
      observation_health: observationHealth,
    });
    return {
      ...migration,
      consecutive_failures: consecutiveFailures,
      observation_health: observationHealth,
    };
  }

  /**
   * Persist the aggregate state, sync the tracking Issue and refresh the
   * funnel gauges. The verified counters are incremented once per migration,
   * the first time it reaches verified - a later regression does not decrement
   * a counter, it moves the migration out of verified on the gauge.
   */
  private async finalize(
    migration: MigrationRecord,
    sites: readonly MigrationSiteRecord[],
    ref: RepoRef | undefined,
    client: PlatformClient | undefined,
    opts: {
      state: MigrationState;
      sha?: string;
      mergeSha?: string;
      mergedAt?: string;
      detail?: string;
      timestamp: string;
      previousState: MigrationState;
      /** True only when a scan actually completed against the code. */
      observed?: boolean;
    },
  ): Promise<VerificationReport> {
    const firstVerified = opts.state === 'verified' && migration.verified_at === undefined;
    if (firstVerified) {
      migrationTaxHours.inc({ state: 'verified' }, migration.estimated_hours);
      migrationTaxCost.inc(
        { state: 'verified', currency: migration.currency },
        migration.estimated_cost,
      );
    }

    const patch: MigrationPatch = {
      state: opts.state,
      detail: opts.detail ?? null,
      updated_at: opts.timestamp,
    };
    if (opts.sha !== undefined) {
      patch.last_checked_sha = opts.sha;
    }
    if (opts.mergeSha !== undefined) {
      patch.merge_sha = opts.mergeSha;
    }
    if (opts.mergedAt !== undefined) {
      patch.merged_at = opts.mergedAt;
    }
    if (firstVerified) {
      patch.verified_at = opts.timestamp;
    }
    if (opts.observed === true) {
      // A completed scan is the only thing that clears failures and resets
      // observation health, and it stamps when the code was last seen.
      patch.consecutive_failures = 0;
      patch.observation_health = 'fresh';
      patch.last_successful_scan_at = opts.timestamp;
    }
    this.db.updateMigration(migration.id, patch);

    const updated: MigrationRecord = {
      ...migration,
      state: opts.state,
      detail: opts.detail,
      updated_at: opts.timestamp,
      last_checked_sha: opts.sha ?? migration.last_checked_sha,
      merge_sha: opts.mergeSha ?? migration.merge_sha,
      merged_at: opts.mergedAt ?? migration.merged_at,
      verified_at: firstVerified ? opts.timestamp : migration.verified_at,
      consecutive_failures: opts.observed === true ? 0 : migration.consecutive_failures,
      observation_health: opts.observed === true ? 'fresh' : migration.observation_health,
      last_successful_scan_at:
        opts.observed === true ? opts.timestamp : migration.last_successful_scan_at,
    };

    if (opts.state !== opts.previousState) {
      await this.syncIssue(
        updated,
        ref,
        client,
        opts.state,
        opts.mergeSha ?? opts.sha,
        opts.detail,
        sites,
      );
    }
    this.refreshFunnelMetrics();
    return this.buildReport(updated, sites, opts.mergeSha ?? opts.sha);
  }

  /** Comment on the tracking Issue and open/close it to match the migration state. */
  private async syncIssue(
    migration: MigrationRecord,
    ref: RepoRef | undefined,
    client: PlatformClient | undefined,
    state: MigrationState,
    sha: string | undefined,
    detail: string | undefined,
    sites: readonly MigrationSiteRecord[],
  ): Promise<void> {
    const issueNumber = migration.issue_number;
    if (issueNumber === undefined || ref === undefined || client === undefined) {
      return;
    }
    if (client.commentOnIssue !== undefined) {
      try {
        await client.commentOnIssue(
          ref,
          issueNumber,
          verificationComment({ state, sha, detail, sites: issueSites(sites) }),
        );
      } catch (error) {
        logger.warn(
          {
            repo: migration.repo_slug,
            issue: issueNumber,
            error: errorMessage(error),
            ...issueWriteHint(error),
          },
          'Could not comment on the migration Issue',
        );
      }
    }
    if (client.setIssueState === undefined) {
      return;
    }
    try {
      if (state === 'verified' || state === 'abandoned') {
        if (!this.hasOtherActiveMigrationsSharingIssue(migration, issueNumber)) {
          await client.setIssueState(ref, issueNumber, 'closed');
        }
      } else if (state === 'partial' || state === 'regression' || state === 'unverifiable') {
        await client.setIssueState(ref, issueNumber, 'open');
      }
    } catch (error) {
      logger.warn(
        {
          repo: migration.repo_slug,
          issue: issueNumber,
          error: errorMessage(error),
          ...issueWriteHint(error),
        },
        'Could not update the migration Issue state',
      );
    }
  }

  private hasOtherActiveMigrationsSharingIssue(
    migration: MigrationRecord,
    issueNumber: number,
  ): boolean {
    return this.db
      .listMigrations({ repoSlug: migration.repo_slug })
      .some(
        other =>
          other.id !== migration.id &&
          other.issue_number === issueNumber &&
          !CLOSED_MIGRATION_STATES.includes(other.state),
      );
  }

  private buildReport(
    migration: MigrationRecord,
    sites: readonly MigrationSiteRecord[],
    sha?: string,
  ): VerificationReport {
    const count = (state: CallSiteState): number =>
      sites.filter(site => site.state === state).length;
    return {
      migrationId: migration.id,
      repoSlug: migration.repo_slug,
      prNumber: migration.pr_number,
      state: migration.state,
      sha: sha ?? migration.merge_sha ?? migration.last_checked_sha,
      verified: count('verified'),
      partial: count('partial'),
      regression: count('regression'),
      unverifiable: count('unverifiable'),
      proposed: count('proposed'),
      detected: count('detected'),
      abandoned: count('abandoned'),
      remaining: sites
        .filter(
          site =>
            site.state === 'partial' ||
            site.state === 'regression' ||
            site.state === 'unverifiable',
        )
        .map(siteSummary),
      issueUrl: migration.issue_url,
      detail: migration.detail,
      observationHealth: migration.observation_health,
      consecutiveFailures: migration.consecutive_failures,
      lastSuccessfulScanAt: migration.last_successful_scan_at,
    };
  }

  /**
   * Publish the funnel gauges from the database: the current state of every
   * migration, and - separately - how recently Ripplefix could observe the
   * tracked migrations of each repository.
   */
  refreshFunnelMetrics(): void {
    migrationFunnelCount.reset();
    migrationFunnelHours.reset();
    for (const row of this.db.getMigrationFunnel()) {
      const label = gaugeState(row.state);
      migrationFunnelCount.set({ state: label }, row.count);
      migrationFunnelHours.set({ state: label }, row.hours);
    }

    // Observation health is separate from the migration state: a transient
    // failure moves these gauges, never the funnel gauges or the Issue.
    verificationObservationHealth.reset();
    verificationLastSuccess.reset();
    const health = new Map<string, Record<ObservationHealth, number>>();
    const lastSuccess = new Map<string, number>();
    for (const migration of this.db.listMigrations({ states: HEAD_RECHECK_STATES })) {
      const repo = migration.repo_slug;
      const counts = health.get(repo) ?? { fresh: 0, stale: 0, unreachable: 0 };
      counts[migration.observation_health] += 1;
      health.set(repo, counts);
      const stamped = migration.last_successful_scan_at;
      if (stamped !== undefined) {
        const epoch = Math.floor(Date.parse(stamped) / 1000);
        if (Number.isFinite(epoch)) {
          lastSuccess.set(repo, Math.max(lastSuccess.get(repo) ?? 0, epoch));
        }
      }
    }
    for (const [repo, counts] of health) {
      verificationObservationHealth.set({ repo, state: 'fresh' }, counts.fresh);
      verificationObservationHealth.set({ repo, state: 'stale' }, counts.stale);
      verificationObservationHealth.set({ repo, state: 'unreachable' }, counts.unreachable);
    }
    for (const [repo, epoch] of lastSuccess) {
      verificationLastSuccess.set({ repo }, epoch);
    }
  }
}
