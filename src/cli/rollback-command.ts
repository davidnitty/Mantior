import { Octokit } from '@octokit/rest';
import chalk from 'chalk';

import { loadConfig } from '../config/loader';
import {
  parseRepoUrl,
  PRReverter,
  type RollbackOutcome,
  type RollbackTarget,
} from '../github/pr-reverter';
import { logger } from '../logger';
import { rollbackManager, type RollbackManager, type RollbackStep } from '../safety/rollback';
import { MantiorDatabase } from '../state/database';

export interface RollbackOptions {
  /** Optional config file — only used to pick up a GitHub token. */
  config?: string;
  /** Scan whose pull requests to roll back (defaults to the latest scan). */
  scan?: string;
  /** A single pull request, by number. */
  pr?: string;
  /** Only pull requests for this repository (owner/name). */
  repo?: string;
  /** Report what would happen without changing anything. */
  dryRun?: boolean;
  json?: boolean;
}

export interface RollbackReport {
  scanId?: number;
  dryRun: boolean;
  considered: number;
  closed: number;
  reverted: number;
  skipped: number;
  failed: number;
  outcomes: RollbackOutcome[];
}

export interface RollbackDeps {
  /** Database the recorded pull requests are read from. */
  db?: MantiorDatabase;
  /** The GitHub side of the rollback. */
  reverter?: PRReverter;
  /** The plan runner the rollback steps are executed with. */
  manager?: RollbackManager;
}

/**
 * Undo the migration pull requests Mantior opened.
 *
 * Every candidate is inspected first: nothing is closed or reverted before
 * the whole set is understood. An open pull request is closed, a merged one
 * gets a compensating pull request, and a closed one is skipped. The work
 * runs as a rollback plan, so a failure in one step never hides the others -
 * and a failure unwinds the steps that already succeeded.
 */
export async function rollbackCommand(
  options: RollbackOptions,
  deps: RollbackDeps = {},
): Promise<RollbackReport> {
  const db = deps.db ?? MantiorDatabase.getInstance();
  const json = options.json === true;
  const dryRun = options.dryRun === true;

  const targets = selectTargets(db, options);
  const report: RollbackReport = {
    scanId: options.scan ? Number.parseInt(options.scan, 10) : db.getLatestScan()?.id,
    dryRun,
    considered: targets.length,
    closed: 0,
    reverted: 0,
    skipped: 0,
    failed: 0,
    outcomes: [],
  };

  if (targets.length === 0) {
    if (!json) {
      console.log(chalk.yellow('\n⚠️  No Mantior pull requests to roll back.'));
    }
    return report;
  }

  let reverter = deps.reverter;
  if (!reverter) {
    const token = resolveToken(options.config);
    if (!token) {
      throw new Error(
        'No GitHub token available. Set GITHUB_TOKEN or point --config at a config with a token.',
      );
    }
    const octokit = new Octokit({ auth: token, userAgent: 'Mantior/1.0' });
    reverter = new PRReverter(octokit, token);
  }
  const activeReverter = reverter;

  // Inspect everything before touching anything.
  const inspected: InspectedTarget[] = [];

  for (const target of targets) {
    const parsed = parseRepoUrl(target.repo);
    if (!parsed) {
      inspected.push({
        target,
        action: 'skipped',
        detail: 'Not a GitHub repository',
        owner: '',
        repo: '',
        headOwner: '',
        headRepo: '',
      });
      continue;
    }

    const state = await reverter.inspect(target);
    inspected.push({
      target,
      action: state.action,
      detail: state.detail,
      owner: parsed.owner,
      repo: parsed.repo,
      mergeSha: state.mergeSha,
      baseRef: state.baseRef,
      headOwner: state.headOwner ?? parsed.owner,
      headRepo: state.headRepo ?? parsed.repo,
      headSha: state.headSha,
    });
  }

  if (!json) {
    console.log(chalk.blue('\n🛡️  MANTIOR ROLLBACK\n'));
    console.log(chalk.gray(`Scan #${report.scanId ?? '-'} — ${inspected.length} pull request(s)`));
    for (const item of inspected) {
      const label = `${item.target.repo}#${item.target.prNumber}`;
      console.log(chalk.gray('  ' + label.padEnd(40) + item.detail));
    }
  }

  if (dryRun) {
    for (const item of inspected) {
      report.outcomes.push({
        repo: item.target.repo,
        prNumber: item.target.prNumber,
        prUrl: item.target.prUrl,
        action: item.action,
        detail: item.detail,
      });
    }
    countOutcomes(report);
    if (!json) {
      console.log(chalk.yellow('\n🧪 DRY RUN — nothing was changed.'));
    }
    return report;
  }

  const outcomes = new Map<string, RollbackOutcome>();
  const steps: RollbackStep[] = [];
  for (const item of inspected) {
    steps.push({
      id: `pr-${item.target.prNumber}`,
      type: 'revert',
      description: `Undo pull request #${item.target.prNumber} in ${item.target.repo}`,
      execute: async () => {
        const outcome = await perform(activeReverter, item);
        outcomes.set(outcomeKey(item), outcome);
        report.outcomes.push(outcome);
      },
      revert: async () => {
        await undo(activeReverter, item, outcomes.get(outcomeKey(item)));
      },
    });
  }

  const manager = deps.manager ?? rollbackManager;
  const planId = manager.createPlan(`rollback-scan-${report.scanId ?? 'all'}`, steps);

  try {
    await manager.executePlan(planId);
  } catch (error) {
    // The manager already recorded which steps failed; the report carries
    // the outcomes that did succeed.
    const message = error instanceof Error ? error.message : String(error);
    const match = /completed with (\d+) error/.exec(message);
    report.failed = match ? Number.parseInt(match[1], 10) : 1;
    if (!json) {
      console.log(
        chalk.red('\n❌ Rollback finished with errors:'),
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  countOutcomes(report);

  if (!json) {
    for (const outcome of report.outcomes) {
      console.log(chalk.green('  ✓ ' + outcome.prUrl + ' — ' + outcome.detail));
    }
    console.log(
      chalk.green(
        `\n✅ Rollback complete: ${report.closed} closed, ${report.reverted} reverted, ${report.skipped} skipped`,
      ),
    );
  }

  return report;
}

interface InspectedTarget {
  target: RollbackTarget;
  action: 'closed' | 'reverted' | 'skipped';
  detail: string;
  owner: string;
  repo: string;
  mergeSha?: string;
  baseRef?: string;
  headOwner: string;
  headRepo: string;
  headSha?: string;
}

/** Perform the rollback for one inspected pull request. */
function perform(reverter: PRReverter, item: InspectedTarget): Promise<RollbackOutcome> {
  if (item.action === 'closed') {
    return reverter.close(item.target, item.owner, item.repo);
  }
  if (item.action === 'reverted') {
    if (!item.mergeSha || !item.baseRef) {
      return Promise.resolve({
        repo: item.target.repo,
        prNumber: item.target.prNumber,
        prUrl: item.target.prUrl,
        action: 'skipped',
        detail: 'The merge commit could not be determined',
      });
    }
    return reverter.revert(
      item.target,
      item.owner,
      item.repo,
      item.mergeSha,
      item.baseRef,
      item.headOwner,
      item.headRepo,
    );
  }
  return Promise.resolve({
    repo: item.target.repo,
    prNumber: item.target.prNumber,
    prUrl: item.target.prUrl,
    action: 'skipped',
    detail: item.detail,
  });
}

/** Undo a rollback step: reopen the pull request, or close the compensating one. */
async function undo(
  reverter: PRReverter,
  item: InspectedTarget,
  outcome?: RollbackOutcome,
): Promise<void> {
  if (item.action === 'closed') {
    await reverter.reopen(item.target, item.owner, item.repo);
    if (item.headSha && item.target.branch) {
      try {
        await reverter.restoreBranch(item.owner, item.repo, item.target.branch, item.headSha);
      } catch (error) {
        logger.warn(
          { repo: item.target.repo, branch: item.target.branch },
          'Could not restore the pull request branch',
        );
      }
    }
    markUndone(outcome);
    return;
  }

  if (item.action === 'reverted' && outcome?.compensatingPrUrl) {
    const number = prNumberFromUrl(outcome.compensatingPrUrl);
    if (number !== undefined) {
      await reverter.closeCompensating(
        item.owner,
        item.repo,
        number,
        `mantior/revert/pr-${item.target.prNumber}`,
      );
    }
    markUndone(outcome);
  }
}

/** Record that a change was undone, so the report does not count it as applied. */
function markUndone(outcome?: RollbackOutcome): void {
  if (!outcome) {
    return;
  }
  outcome.undone = true;
  outcome.detail = outcome.detail + ' (undone: another step failed)';
}

/** The pull request number in a GitHub pull request URL. */
function prNumberFromUrl(url: string): number | undefined {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

/** Key under which an outcome is remembered, so it can be undone. */
function outcomeKey(item: InspectedTarget): string {
  return item.target.repo + '#' + item.target.prNumber;
}

/** The pull requests the command should consider. */
function selectTargets(db: MantiorDatabase, options: RollbackOptions): RollbackTarget[] {
  const prFilter = options.pr ? Number.parseInt(options.pr, 10) : undefined;
  const repoFilter = options.repo?.toLowerCase();

  let records;
  if (prFilter !== undefined) {
    records = db.getLatestPRs(200);
  } else if (options.scan) {
    const scanId = Number.parseInt(options.scan, 10);
    records = Number.isInteger(scanId) ? db.getPRsForScan(scanId) : [];
  } else {
    const latest = db.getLatestScan();
    records = latest ? db.getPRsForScan(latest.id) : db.getLatestPRs(200);
  }

  return records
    .filter(record => prFilter === undefined || record.pr_number === prFilter)
    .filter(record => {
      if (!repoFilter) {
        return true;
      }
      return record.repo.toLowerCase().includes(repoFilter);
    })
    .map(record => ({
      repo: record.repo,
      prNumber: record.pr_number,
      prUrl: record.pr_url,
      branch: record.branch,
      status: record.status,
    }));
}

/** A GitHub token from the config file, or from the environment. */
function resolveToken(configPath?: string): string {
  if (configPath) {
    try {
      const config = loadConfig(configPath);
      const token = config.security.github_token ?? process.env.GITHUB_TOKEN;
      if (token) {
        return token;
      }
    } catch {
      // A missing or broken config is not fatal here: the environment token
      // may still be enough to reach GitHub.
    }
  }
  return process.env.GITHUB_TOKEN ?? '';
}

function countOutcomes(report: RollbackReport): void {
  report.closed = report.outcomes.filter(
    outcome => outcome.action === 'closed' && outcome.undone !== true,
  ).length;
  report.reverted = report.outcomes.filter(
    outcome => outcome.action === 'reverted' && outcome.undone !== true,
  ).length;
  report.skipped = report.outcomes.filter(
    outcome => outcome.action === 'skipped' || outcome.undone === true,
  ).length;
}
