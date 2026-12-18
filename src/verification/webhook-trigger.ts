import { loadConfig } from '../config/loader';
import { logger } from '../logger';
import type { PlatformCredentialSources } from '../platforms/registry';
import { MantiorDatabase } from '../state/database';

import { MigrationService } from './service';

const CONFIG_PATH = process.env.MANTIOR_CONFIG ?? 'mantior.yaml';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Platform credentials from the config; a missing or invalid config is not fatal. */
function loadSecurity(): PlatformCredentialSources {
  try {
    return loadConfig(CONFIG_PATH).security;
  } catch (error) {
    logger.warn(
      { error: errorMessage(error) },
      'Could not load the config for verification; continuing without platform credentials',
    );
    return {};
  }
}

/**
 * Verify a tracked migration when its pull request merges. Triggered by the
 * signed pull_request webhook; safe to call more than once for the same PR.
 */
export async function triggerMergedVerification(
  repoSlug: string,
  prNumber: number,
  mergeSha?: string,
): Promise<void> {
  try {
    const db = MantiorDatabase.getInstance();
    if (db.getMigrationByPr(repoSlug, prNumber) === undefined) {
      logger.debug(
        { repo: repoSlug, prNumber },
        'Merged pull request is not a tracked migration; skipping verification',
      );
      return;
    }
    const service = new MigrationService({ db });
    const report = await service.verifyMerged(repoSlug, prNumber, mergeSha, loadSecurity());
    if (report !== undefined) {
      logger.info(
        {
          repo: repoSlug,
          prNumber,
          state: report.state,
          verified: report.verified,
          partial: report.partial,
          unverifiable: report.unverifiable,
        },
        'Merged migration verification finished',
      );
    }
  } catch (error) {
    logger.error(
      { repo: repoSlug, prNumber, error: errorMessage(error) },
      'Merged migration verification failed',
    );
  }
}

/** Mark a tracked migration abandoned when its pull request is closed without merging. */
export async function triggerAbandonedMigration(repoSlug: string, prNumber: number): Promise<void> {
  try {
    const db = MantiorDatabase.getInstance();
    if (db.getMigrationByPr(repoSlug, prNumber) === undefined) {
      return;
    }
    const service = new MigrationService({ db });
    const report = await service.abandon(repoSlug, prNumber, loadSecurity());
    if (report !== undefined) {
      logger.info(
        { repo: repoSlug, prNumber, state: report.state },
        'Closed migration pull request marked abandoned',
      );
    }
  } catch (error) {
    logger.error(
      { repo: repoSlug, prNumber, error: errorMessage(error) },
      'Could not mark the migration abandoned',
    );
  }
}
