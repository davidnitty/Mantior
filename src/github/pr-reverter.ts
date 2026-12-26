import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import simpleGit from 'simple-git';

import { logger } from '../logger';
import { detectPlatform } from '../platforms/detect';
import type {
  PlatformClient,
  PlatformClientFactory,
  PlatformKind,
  RepoRef,
} from '../platforms/platform';

/** What undoing a pull request means. */
export type RollbackAction = 'closed' | 'reverted' | 'skipped';

export interface RollbackTarget {
  /** Consumer repository, as recorded when the pull request was opened. */
  repo: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  status: string;
  /** The platform the pull request lives on, when it was recorded. */
  platform?: PlatformKind;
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

/** What a rollback decided to do with one pull request, and why. */
export interface RollbackInspection {
  action: RollbackAction;
  detail: string;
  state: string;
  merged: boolean;
  mergeSha?: string;
  baseRef?: string;
  headRef?: string;
  headOwner?: string;
  headRepo?: string;
  headSha?: string;
  /** The repository the pull request lives on, when it could be resolved. */
  ref?: RepoRef;
}

/**
 * Undoes the migration pull requests Ripplefix opened.
 *
 * An open pull request is closed and its branch deleted. A merged one gets a
 * compensating pull request that reverts the merge commit - Ripplefix never
 * merges anything itself, so the revert is a reviewable change too.
 */
export class PRReverter {
  private readonly clients = new Map<string, PlatformClient>();

  constructor(private readonly clientFor: PlatformClientFactory) {}

  /** The client for a repository, created once per repository. */
  private client(ref: RepoRef): PlatformClient {
    const key = `${ref.platform}:${ref.host}:${ref.fullPath}`;
    const existing = this.clients.get(key);
    if (existing) {
      return existing;
    }
    const client = this.clientFor(ref);
    this.clients.set(key, client);
    return client;
  }

  /** The repository a recorded pull request belongs to. */
  resolve(target: RollbackTarget): RepoRef | undefined {
    const detected = detectPlatform(target.repo);
    if (detected) {
      return detected;
    }
    // A recorded platform rescues a self-hosted repository whose host is
    // not one of the known ones.
    return target.platform ? detectPlatform(target.repo, { platform: target.platform }) : undefined;
  }

  /** The live state of a recorded pull request. */
  async inspect(target: RollbackTarget): Promise<RollbackInspection> {
    const ref = this.resolve(target);
    if (!ref) {
      return {
        action: 'skipped',
        detail: `Not a supported repository: ${target.repo}`,
        state: 'unknown',
        merged: false,
      };
    }

    const info = await this.client(ref).getPullRequest(ref, target.prNumber);
    const action = decideRollback(info.state, info.merged);

    return {
      action,
      detail:
        action === 'closed'
          ? 'Pull request is open; closing it and deleting the branch'
          : action === 'reverted'
            ? 'Pull request was merged; opening a compensating pull request'
            : 'Pull request is closed and was never merged; nothing to undo',
      state: info.state,
      merged: info.merged,
      mergeSha: info.mergeSha,
      baseRef: info.baseRef,
      headRef: info.headRef,
      headOwner: info.headOwner,
      headRepo: info.headRepo,
      headSha: info.headSha,
      ref,
    };
  }

  /** Close an open pull request and delete the branch it came from. */
  async close(target: RollbackTarget, ref: RepoRef): Promise<RollbackOutcome> {
    const client = this.client(ref);
    await client.setPullRequestState(ref, target.prNumber, 'closed');

    let detail = 'Pull request closed';
    if (target.branch) {
      try {
        await client.deleteBranch(ref, target.branch);
        detail = 'Pull request closed and branch deleted';
      } catch (error) {
        // A branch that is already gone is not a failure of the rollback.
        logger.warn(
          {
            repo: target.repo,
            branch: target.branch,
            error: error instanceof Error ? error.message : error,
          },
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
  async reopen(target: RollbackTarget, ref: RepoRef): Promise<void> {
    await this.client(ref).setPullRequestState(ref, target.prNumber, 'open');
  }

  /** Restore a branch that a rollback deleted, at the pull request's head commit. */
  async restoreBranch(ref: RepoRef, branch: string, sha: string): Promise<void> {
    await this.client(ref).createBranch(ref, branch, sha);
  }

  /**
   * Open a compensating pull request that reverts a merged migration.
   * The merge commit is reverted on a fresh branch and pushed as a new pull
   * request - the same reviewable shape as every other Ripplefix change.
   */
  async revert(
    target: RollbackTarget,
    ref: RepoRef,
    mergeSha: string,
    baseRef: string,
    headOwner?: string,
    headRepo?: string,
  ): Promise<RollbackOutcome> {
    const client = this.client(ref);
    const dir = await mkdtemp(join(tmpdir(), 'ripplefix-rollback-'));
    const branch = `ripplefix/revert/pr-${target.prNumber}`;

    try {
      const git = simpleGit(dir);
      await git.clone(client.authenticatedRemoteUrl(ref, ref.owner), dir, ['--branch', baseRef]);
      await git.addConfig('user.name', 'Ripplefix');
      await git.addConfig('user.email', 'ripplefix@users.noreply.github.com');
      await git.checkoutLocalBranch(branch);
      // git revert needs the mainline parent of a merge commit (-m 1).
      await git.revert(mergeSha, { '-m': '1', '--no-edit': null });

      const owner = headOwner ?? ref.owner;
      const repoName = headRepo ?? ref.repo;
      const remoteUrl = client.authenticatedRemoteUrl({ ...ref, repo: repoName }, owner);
      await git.addRemote('rollback', remoteUrl);
      await git.push('rollback', branch, ['--set-upstream']);

      const opened = await client.openPullRequest({
        ref,
        headBranch: branch,
        headOwner: owner,
        baseBranch: baseRef,
        title: `Revert "Ripplefix migration" (PR #${target.prNumber})`,
        body: [
          '## Revert of a Ripplefix migration',
          '',
          `This pull request reverts the merge of ${target.prUrl}.`,
          '',
          'The API change that migration targeted has been rolled back, so this',
          'pull request restores the previous contract in the consumer.',
          '',
          'Opened by `ripplefix rollback`. Merging stays a human decision.',
        ].join('\n'),
      });

      return {
        repo: target.repo,
        prNumber: target.prNumber,
        prUrl: target.prUrl,
        action: 'reverted',
        detail: 'Compensating pull request opened',
        compensatingPrUrl: opened.url,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Close a compensating pull request a failed rollback had opened,
   * and delete the branch that carried it.
   */
  async closeCompensating(ref: RepoRef, prNumber: number, branch: string): Promise<void> {
    const client = this.client(ref);
    await client.setPullRequestState(ref, prNumber, 'closed');

    if (!branch) {
      return;
    }
    try {
      await client.deleteBranch(ref, branch);
    } catch (error) {
      // A branch that is already gone is not a failure of the undo.
      logger.warn(
        { repo: ref.fullPath, branch, error: error instanceof Error ? error.message : error },
        'Could not delete the compensating branch',
      );
    }
  }
}
