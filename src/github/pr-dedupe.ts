import { logger } from '../logger';
import type { PlatformClientFactory, RepoRef } from '../platforms/platform';

export interface DedupeResult {
  exists: boolean;
  prNumber?: number;
  prUrl?: string;
}

const STALE_DAYS = 7;

/**
 * Idempotency guard for PR creation: skips when a PR from the same branch is
 * already open, and closes Ripplefix PRs that have been sitting unmerged too
 * long (they get re-created fresh on the next scan once they go stale).
 */
export class PRDeduplicator {
  constructor(private readonly clientFor: PlatformClientFactory) {}

  async findExistingPR(ref: RepoRef, branchName: string): Promise<DedupeResult> {
    const client = this.clientFor(ref);
    try {
      const pulls = await client.listOpenPullRequests(ref, branchName || undefined);
      const match = branchName
        ? pulls[0]
        : pulls.find(pull => (pull.title ?? '').includes('Ripplefix'));
      if (match) {
        return { exists: true, prNumber: match.number, prUrl: match.url };
      }
    } catch (error) {
      logger.warn(
        {
          owner: ref.owner,
          repo: ref.repo,
          branchName,
          error: error instanceof Error ? error.message : error,
        },
        'Failed to list existing PRs',
      );
    }

    return { exists: false };
  }

  async closeStalePRs(ref: RepoRef, branchName: string): Promise<void> {
    const client = this.clientFor(ref);
    try {
      const pulls = await client.listOpenPullRequests(ref, branchName || undefined);
      const cutoff = new Date(Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000);
      for (const pull of pulls) {
        if (pull.createdAt && new Date(pull.createdAt) < cutoff) {
          await client.setPullRequestState(ref, pull.number, 'closed');
          logger.info(
            { owner: ref.owner, repo: ref.repo, prNumber: pull.number },
            'Closed stale PR',
          );
        }
      }
    } catch (error) {
      logger.warn(
        {
          owner: ref.owner,
          repo: ref.repo,
          branchName,
          error: error instanceof Error ? error.message : error,
        },
        'Failed to close stale PRs',
      );
    }
  }
}
