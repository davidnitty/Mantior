import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import simpleGit, { type SimpleGit } from 'simple-git';

import { logger } from '../logger';

/**
 * Clones consumer repositories to a fresh temp directory and cleans up after.
 * Shallow clones keep disk and network usage low when scanning many consumers.
 * All processing is ephemeral — no source code is persisted.
 */
/** Strip embedded credentials from a clone URL before it reaches a log. */
export function sanitizeRepoUrl(repoUrl: string): string {
  return repoUrl.replace(/^(\w+:\/\/)[^@/]*@/, '$1');
}

export class RepoCloner {
  private readonly git: SimpleGit = simpleGit({ maxConcurrentProcesses: 1 });

  async clone(repoUrl: string, branch?: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'ripplefix-consumer-'));
    logger.info({ repoUrl: sanitizeRepoUrl(repoUrl), dir }, 'Cloning repository');

    const options: string[] = ['--depth', '1'];
    if (branch) {
      options.push('--branch', branch);
    }
    try {
      await this.git.clone(repoUrl, dir, options);
    } catch (error) {
      // A failed clone must not leave its temp directory behind.
      await this.cleanup(dir);
      throw error;
    }
    return dir;
  }

  /**
   * Clone a repository at one specific commit (for example a merge commit).
   *
   * Fetches the commit by SHA into a fresh temp directory. A server that
   * refuses the SHA fails loudly: the caller marks the verification
   * unverifiable. It never falls back to the default branch, because
   * verifying the wrong tree is worse than not verifying at all.
   */
  async cloneAt(repoUrl: string, sha: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'ripplefix-verify-'));
    logger.info({ repoUrl: sanitizeRepoUrl(repoUrl), sha, dir }, 'Cloning repository at commit');
    const git = simpleGit(dir);
    try {
      await git.init();
      await git.addRemote('origin', repoUrl);
      await git.fetch(['--depth', '1', 'origin', sha]);
      await git.checkout('FETCH_HEAD');
    } catch (error) {
      await this.cleanup(dir);
      throw error;
    }
    return dir;
  }

  /** The commit currently checked out in a clone, used as the last-checked SHA. */
  async headSha(dir: string): Promise<string> {
    const sha = await simpleGit(dir).revparse(['HEAD']);
    return sha.trim();
  }

  async cleanup(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true });
  }
}
