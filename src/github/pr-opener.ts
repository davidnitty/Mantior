import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import simpleGit from 'simple-git';

import type { RipplefixConfig } from '../config/loader';
import type { BreakingChange } from '../diff/engine';
import { logger } from '../logger';
import { prsOpened } from '../metrics';
import type { PlatformClient, PlatformKind, RepoRef } from '../platforms/platform';
import { createPlatformClient, hasAnyToken, resolveRepo } from '../platforms/registry';

export enum PROpeningStrategy {
  DIRECT = 'direct',
  FORK = 'fork',
}

export interface PROptions {
  strategy?: PROpeningStrategy;
  commitMessage?: string;
  prTitle?: string;
  prBody?: string;
  labels?: string[];
  reviewers?: string[];
  draft?: boolean;
  /** The platform of the repository, when it cannot be derived from the URL. */
  platform?: PlatformKind;
}

export interface PROpeningResult {
  prUrl: string;
  prNumber: number;
  branchName: string;
  strategy: PROpeningStrategy;
  repo: string;
  owner: string;
}

const BRANCH_PREFIX = 'ripplefix/auto-fix';

/**
 * Pull request opener, across platforms.
 *
 * The git work - branch, files, commit, push - is the same everywhere; what
 * differs per platform (forks, tokens, PR or MR creation, labels, reviewers)
 * lives behind the platform client.
 */
export class PROpener {
  constructor(private readonly config: RipplefixConfig) {}

  get enabled(): boolean {
    return hasAnyToken(this.config.security);
  }

  async createPR(
    repoPath: string,
    repoUrl: string,
    baseBranch: string,
    fixedFiles: Record<string, string>,
    changes: BreakingChange[],
    options: PROptions = {},
  ): Promise<PROpeningResult> {
    const startTime = Date.now();

    const ref = resolveRepo(repoUrl, this.config.security, options.platform);
    if (!ref) {
      throw new Error(`Unsupported repository URL: ${repoUrl}`);
    }
    const client = createPlatformClient(ref, this.config.security);

    logger.info(
      { repoUrl, platform: ref.platform, baseBranch, changeCount: changes.length },
      'Creating PR',
    );

    const { strategy, targetOwner } = await this.determineStrategy(client, ref, options.strategy);
    const branchName = this.generateBranchName();

    const git = simpleGit(repoPath);
    await git.checkoutLocalBranch(branchName);

    for (const [filePath, content] of Object.entries(fixedFiles)) {
      const absolutePath = join(repoPath, filePath);
      const dir = dirname(absolutePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(absolutePath, content, 'utf8');
      await git.add(filePath);
    }

    const commitMessage = options.commitMessage ?? this.generateCommitMessage(changes);
    await git.commit(commitMessage);

    const remote = strategy === PROpeningStrategy.FORK ? 'fork' : 'origin';
    const targetRepoUrl = client.authenticatedRemoteUrl(ref, targetOwner);
    if (strategy === PROpeningStrategy.FORK) {
      await git.addRemote(remote, targetRepoUrl);
    }
    await git.push(remote, branchName, ['--set-upstream']);

    const opened = await client.openPullRequest({
      ref,
      headBranch: branchName,
      headOwner: targetOwner,
      baseBranch,
      title: options.prTitle ?? this.generatePRTitle(changes),
      body: options.prBody ?? this.generatePRBody(changes),
      labels: options.labels,
      reviewers: options.reviewers,
      draft: options.draft,
    });

    prsOpened.inc({ repo: ref.repo, status: 'success' });
    logger.info(
      {
        prUrl: opened.url,
        prNumber: opened.number,
        duration: (Date.now() - startTime) / 1000,
        strategy,
        platform: ref.platform,
      },
      'PR opened successfully',
    );

    return {
      prUrl: opened.url,
      prNumber: opened.number,
      branchName,
      strategy,
      repo: ref.repo,
      owner: ref.owner,
    };
  }

  // ──────────────────────────────────────────────
  // STRATEGY
  // ──────────────────────────────────────────────

  private async determineStrategy(
    client: PlatformClient,
    ref: RepoRef,
    preferred?: PROpeningStrategy,
  ): Promise<{ strategy: PROpeningStrategy; targetOwner: string }> {
    if (preferred === PROpeningStrategy.FORK) {
      return { strategy: PROpeningStrategy.FORK, targetOwner: await client.ensureFork(ref) };
    }
    if (await client.canPushDirectly(ref)) {
      return { strategy: PROpeningStrategy.DIRECT, targetOwner: ref.owner };
    }
    try {
      return { strategy: PROpeningStrategy.FORK, targetOwner: await client.ensureFork(ref) };
    } catch (error) {
      logger.warn(
        { owner: ref.owner, repo: ref.repo, error: error instanceof Error ? error.message : error },
        'Failed to create fork',
      );
      throw new Error(`Cannot open PR: no write access and cannot fork ${ref.owner}/${ref.repo}`);
    }
  }

  // ──────────────────────────────────────────────
  // MESSAGES
  // ──────────────────────────────────────────────

  private generatePRTitle(changes: BreakingChange[]): string {
    const types = [...new Set(changes.map(change => change.type))];
    return `🛡️ [Ripplefix] Auto-fix ${changes.length} breaking API change${changes.length > 1 ? 's' : ''} (${types.join(', ')})`;
  }

  private generatePRBody(changes: BreakingChange[]): string {
    const changeDetails = changes.map(change => `- \`${change.message}\``).join('\n');
    return `
## 🛡️ Ripplefix – Automated Migration PR

Ripplefix detected breaking changes in your upstream API and automatically fixed the affected call sites.

### 📊 Changes Applied

${changeDetails}

### 📋 Next Steps

1. ✅ **Review the changes** in the "Files changed" tab
2. ✅ **Run your tests** locally or wait for CI
3. ✅ **Approve and merge** when ready

### 🔍 What is Ripplefix?

Ripplefix is an AI agent that scans consumer codebases, detects breaking API changes, and opens production-ready PRs to fix them.

---

*This PR was generated automatically. Please review carefully before merging.*
`;
  }

  private generateCommitMessage(changes: BreakingChange[]): string {
    const details = changes.map(change => `- ${change.message}`).join('\n');
    return `fix: auto-resolve breaking API changes\n\n${details}\n\nGenerated by Ripplefix`;
  }

  private generateBranchName(): string {
    const timestamp = Date.now();
    const random = Math.random().toString(36).slice(2, 8);
    return `${BRANCH_PREFIX}-${timestamp}-${random}`;
  }
}
