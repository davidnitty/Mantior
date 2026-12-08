import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Octokit } from '@octokit/rest';
import simpleGit from 'simple-git';

import { logger } from '../logger';

/** What undoing a pull request means. */
export type RollbackAction = 'closed' | 'reverted' | 'skipped';

export interface RollbackTarget {
  /** Consumer repository, as recorded when the pull request was opened. */
  repo: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  status: string;
}

export interface RollbackOutcome {
  repo: string;
  prNumber: number;
  prUrl: string;
  action: RollbackAction;
  detail: string;
  /** The compensating pull request, when a merged migration was reverted. */
  compensatingPrUrl?: string;
  /** True when the change was undone again because another step failed. */
  undone?: boolean;
}

/**
 * What undoing a pull request means, given its live state:
 *
 *  - still open  -> close it; the consumer never got the change
 *  - merged      -> open a compensating pull request that reverts the merge
 *  - closed      -> nothing happened, nothing to undo
 */
export function decideRollback(state: string, merged: boolean): RollbackAction {
  if (merged) {
    return 'reverted';
  }
  return state === 'open' ? 'closed' : 'skipped';
}

/** Owner and repository of a GitHub URL, or undefined when it is not one. */
export function parseRepoUrl(url: string): { owner: string; repo: string } | undefined {
  const match = /github\.com[/:]([^/]+)\/([^/.]+)(?:\.git)?(?:\/|$)/.exec(url);
  if (!match) {
    return undefined;
  }
  return { owner: match[1], repo: match[2] };
}

/**
 * Undoes the migration pull requests Mantior opened.
 *
 * An open pull request is closed and its branch deleted. A merged one gets a
 * compensating pull request that reverts the merge commit - Mantior never
 * merges anything itself, so the revert is a reviewable change too.
 */
export class PRReverter {
  private readonly git = simpleGit({ maxConcurrentProcesses: 1 });

  constructor(
    private readonly octokit: Octokit,
    private readonly token: string,
  ) {}

  /** The live state of a recorded pull request. */
  async inspect(target: RollbackTarget): Promise<{
    action: RollbackAction;
    detail: string;
    state: string;
    merged: boolean;
    mergeSha?: string;
    baseRef?: string;
    headOwner?: string;
    headRepo?: string;
    headSha?: string;
  }> {
    const parsed = parseRepoUrl(target.repo);
    if (!parsed) {
      return {
        action: 'skipped',
        detail: `Not a GitHub repository: ${target.repo}`,
        state: 'unknown',
        merged: false,
      };
    }

    const { data } = await this.octokit.pulls.get({
      owner: parsed.owner,
      repo: parsed.repo,
      pull_number: target.prNumber,
    });

    const merged = data.merged === true;
    const state = String(data.state);
    const action = decideRollback(state, merged);

    return {
      action,
      detail:
        action === 'closed'
          ? 'Pull request is open; closing it and deleting the branch'
          : action === 'reverted'
            ? 'Pull request was merged; opening a compensating pull request'
            : 'Pull request is closed and was never merged; nothing to undo',
      state,
      merged,
      mergeSha: data.merge_commit_sha ?? undefined,
      baseRef: data.base?.ref ?? undefined,
      headOwner: data.head?.repo?.owner?.login ?? undefined,
      headRepo: data.head?.repo?.name ?? undefined,
      headSha: data.head?.sha ?? undefined,
    };
  }

  /** Close an open pull request and delete the branch it came from. */
  async close(target: RollbackTarget, owner: string, repo: string): Promise<RollbackOutcome> {
    await this.octokit.pulls.update({
      owner,
      repo,
      pull_number: target.prNumber,
      state: 'closed',
    });

    let detail = 'Pull request closed';
    if (target.branch) {
      try {
        await this.octokit.git.deleteRef({
          owner,
          repo,
          ref: `heads/${target.branch}`,
        });
        detail = 'Pull request closed and branch deleted';
      } catch (error) {
        // A branch that is already gone is not a failure of the rollback.
        logger.warn(
          { repo, branch: target.branch, error: error instanceof Error ? error.message : error },
          'Could not delete the pull request branch',
        );
        detail = 'Pull request closed (branch could not be deleted)';
      }
    }

    return {
      repo: target.repo,
      prNumber: target.prNumber,
      prUrl: target.prUrl,
      action: 'closed',
      detail,
    };
  }

  /** Reopen a pull request that a rollback closed. */
  async reopen(target: RollbackTarget, owner: string, repo: string): Promise<void> {
    await this.octokit.pulls.update({
      owner,
      repo,
      pull_number: target.prNumber,
      state: 'open',
    });
  }

  /**
   * Restore a branch that a rollback deleted, at the pull request's head commit.
   * The commit is still in the repository's object store, so the branch can
   * be recreated exactly as it was before the rollback.
   */
  async restoreBranch(owner: string, repo: string, branch: string, sha: string): Promise<void> {
    await this.octokit.git.createRef({
      owner,
      repo,
      ref: 'refs/heads/' + branch,
      sha,
    });
  }

  /**
   * Close a compensating pull request a failed rollback had opened,
   * and delete the branch that carried it.
   */
  async closeCompensating(
    owner: string,
    repo: string,
    prNumber: number,
    branch: string,
  ): Promise<void> {
    await this.octokit.pulls.update({
      owner,
      repo,
      pull_number: prNumber,
      state: 'closed',
    });

    if (!branch) {
      return;
    }
    try {
      await this.octokit.git.deleteRef({
        owner,
        repo,
        ref: 'heads/' + branch,
      });
    } catch (error) {
      // A branch that is already gone is not a failure of the undo.
      logger.warn(
        { repo, branch, error: error instanceof Error ? error.message : error },
        'Could not delete the compensating branch',
      );
    }
  }

  /**
   * Open a compensating pull request that reverts a merged migration.
   * The merge commit is reverted on a fresh branch and pushed as a new pull
   * request - the same reviewable shape as every other Mantior change.
   */
  async revert(
    target: RollbackTarget,
    owner: string,
    repo: string,
    mergeSha: string,
    baseRef: string,
    headOwner: string,
    headRepo: string,
  ): Promise<RollbackOutcome> {
    const dir = await mkdtemp(join(tmpdir(), 'mantior-rollback-'));
    const branch = `mantior/revert/pr-${target.prNumber}`;

    try {
      const git = simpleGit(dir);
      await git.clone(target.repo, dir, ['--branch', baseRef]);
      await git.addConfig('user.name', 'Mantior');
      await git.addConfig('user.email', 'mantior@users.noreply.github.com');
      await git.checkoutLocalBranch(branch);
      // git revert needs the mainline parent of a merge commit (-m 1).
      await git.revert(mergeSha, { '-m': '1', '--no-edit': null });

      const remoteUrl = `https://x-access-token:${this.token}@github.com/${headOwner}/${headRepo}.git`;
      await git.addRemote('rollback', remoteUrl);
      await git.push('rollback', branch, ['--set-upstream']);

      const { data } = await this.octokit.pulls.create({
        owner,
        repo,
        head: `${headOwner}:${branch}`,
        base: baseRef,
        title: `Revert "Mantior migration" (PR #${target.prNumber})`,
        body: [
          '## Revert of a Mantior migration',
          '',
          `This pull request reverts the merge of ${target.prUrl}.`,
          '',
          'The API change that migration targeted has been rolled back, so this',
          'pull request restores the previous contract in the consumer.',
          '',
          'Opened by `mantior rollback`. Merging stays a human decision.',
        ].join('\n'),
      });

      return {
        repo: target.repo,
        prNumber: target.prNumber,
        prUrl: target.prUrl,
        action: 'reverted',
        detail: 'Compensating pull request opened',
        compensatingPrUrl: data.html_url,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
