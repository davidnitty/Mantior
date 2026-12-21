import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as readline from 'node:readline';

import chalk from 'chalk';

import { loadConfig } from '../config/loader';
import { DiffEngine, type BreakingChange } from '../diff/engine';
import {
  mergeDiscoveredConsumers,
  type DiscoveredConsumer,
  type MergeConsumersResult,
} from '../discover/config-writer';
import {
  FALLBACK_LANGUAGE,
  SEARCHABLE_CHANGE_TYPES,
  discoverOrganization,
  isSearchableChange,
  type DiscoverReport,
  type DiscoveryCloner,
  type DiscoveryWalker,
} from '../discover/organization-discovery';
import type { OrganizationDiscoveryClient } from '../platforms/platform';
import { createOrganizationDiscoveryClient } from '../platforms/registry';

export interface DiscoverCliOptions {
  org?: string;
  config?: string;
  platform?: string;
  json?: boolean;
  write?: boolean;
}

export interface DiscoverWriteResult {
  performed: boolean;
  path: string;
  added: number;
  existing: number;
}

export interface DiscoverCliReport extends DiscoverReport {
  configPath: string;
  consumersToAdd: DiscoveredConsumer[];
  warnings: string[];
  write: DiscoverWriteResult | null;
}

export interface DiscoverCommandDeps {
  client?: OrganizationDiscoveryClient | undefined;
  cloner?: DiscoveryCloner | undefined;
  walker?: DiscoveryWalker | undefined;
  compare?: (reference: string, spec: string) => Promise<BreakingChange[]>;
  confirm?: (question: string) => Promise<boolean>;
  writeConfig?: (path: string, yaml: string) => void;
  log?: (line: string) => void;
  isTTY?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function askConfirm(question: string): Promise<boolean> {
  return new Promise<boolean>(resolvePromise => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let settled = false;
    const finish = (value: boolean): void => {
      if (!settled) {
        settled = true;
        resolvePromise(value);
      }
    };
    rl.question(question, answer => {
      finish(/^y(es)?$/i.test(answer.trim()));
      rl.close();
    });
    rl.on('close', () => finish(false));
  });
}

function mergeOrThrow(
  yamlText: string,
  entries: readonly DiscoveredConsumer[],
): MergeConsumersResult {
  try {
    return mergeDiscoveredConsumers(yamlText, entries);
  } catch (error) {
    throw new Error(errorMessage(error));
  }
}

function formatDiscoverReport(
  report: DiscoverReport,
  warnings: readonly string[],
  consumersToAdd: readonly DiscoveredConsumer[],
): string {
  const lines: string[] = [];
  lines.push(
    chalk.blue('\n🔎 Mantior Discover - organization ' + report.org + ' on ' + report.platform),
  );
  lines.push(
    chalk.gray(
      '  API diff: ' +
        String(report.changesConsidered) +
        ' change(s) · searchable in code: ' +
        String(report.searchableChanges) +
        ' (' +
        SEARCHABLE_CHANGE_TYPES.join(', ') +
        ')',
    ),
  );
  for (const warning of warnings) {
    lines.push(chalk.yellow('  ⚠️  ' + warning));
  }
  lines.push('');
  const summary = report.summary;
  lines.push(
    chalk.bold(
      '  Repositories: ' +
        String(summary.listed) +
        ' listed · ' +
        String(summary.scanned) +
        ' scanned · ' +
        String(summary.withCallSites) +
        ' with call sites · ' +
        String(summary.clean) +
        ' clean · ' +
        String(summary.unverifiable) +
        ' unverifiable · ' +
        String(summary.skipped) +
        ' skipped',
    ),
  );
  const lowConfidence = report.repositories.filter(repo => repo.confidence === 'low');
  if (lowConfidence.length > 0) {
    lines.push(
      chalk.yellow(
        '  Low confidence: ' +
          String(lowConfidence.length) +
          ' scanned without a recognized root manifest (language: ' +
          FALLBACK_LANGUAGE +
          ', regex fallback) - review before trusting clean results',
      ),
    );
  }
  if (summary.callSites > 0) {
    lines.push(
      chalk.gray(
        '  Call sites: ' +
          String(summary.astCallSites) +
          ' AST-confirmed · ' +
          String(summary.regexMatches) +
          ' regex fallback match(es) needing review',
      ),
    );
  }
  const withSites = report.repositories.filter(repo => repo.callSites.length > 0);
  if (withSites.length > 0) {
    lines.push('');
    lines.push(chalk.bold('  Repositories calling the changed API:'));
    for (const repo of withSites) {
      const scannerLabel =
        repo.scanner === 'ast'
          ? 'AST-confirmed'
          : repo.confidence === 'low'
            ? 'regex fallback (low confidence) - review'
            : 'regex fallback - review';
      lines.push(
        chalk.green('    ' + repo.fullName + '  ') +
          chalk.gray(
            '· ' +
              (repo.language ?? '?') +
              ' · ' +
              scannerLabel +
              ' · ' +
              String(repo.callSites.length) +
              ' call site(s)' +
              (repo.configured ? ' · already in mantior.yaml' : ''),
          ),
      );
      for (const site of repo.callSites.slice(0, 10)) {
        lines.push(
          chalk.gray(
            '      ' +
              site.file +
              ':' +
              String(site.line) +
              '  ' +
              site.target +
              '  - ' +
              site.message,
          ),
        );
      }
      if (repo.callSites.length > 10) {
        lines.push(chalk.gray('      ... and ' + String(repo.callSites.length - 10) + ' more'));
      }
    }
  }
  if (report.unverifiable.length > 0) {
    lines.push('');
    lines.push(
      chalk.yellow(
        '  ❓ Unverifiable (' +
          String(report.unverifiable.length) +
          ') - not checked, never counted as clean:',
      ),
    );
    for (const item of report.unverifiable) {
      lines.push(chalk.yellow('    ' + item.fullName + ' - ' + item.detail));
    }
  }
  if (report.skipped.length > 0) {
    const counts = new Map<string, number>();
    for (const item of report.skipped) {
      counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
    }
    const parts = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([reason, count]) => reason + ' ' + String(count));
    lines.push('');
    lines.push(chalk.gray('  Skipped: ' + parts.join(' · ')));
  }
  const clean = report.repositories.filter(repo => repo.status === 'clean');
  if (clean.length > 0) {
    const shown = clean
      .slice(0, 20)
      .map(repo => repo.fullName + (repo.confidence === 'low' ? ' (low confidence)' : ''));
    const names =
      shown.join(', ') +
      (clean.length > shown.length
        ? ', ... +' + String(clean.length - shown.length) + ' more'
        : '');
    lines.push(chalk.gray('  Scanned with no matching call sites: ' + names));
  }
  if (consumersToAdd.length > 0) {
    const lowConfidenceUrls = new Set(
      report.repositories
        .filter(repo => repo.confidence === 'low')
        .map(repo => repo.htmlUrl.replace(/\/+$/, '') + '.git'),
    );
    lines.push('');
    lines.push(
      chalk.gray(
        '  Discovered consumers: ' +
          consumersToAdd
            .map(entry =>
              lowConfidenceUrls.has(entry.repo) ? entry.repo + ' (low confidence)' : entry.repo,
            )
            .join(', '),
      ),
    );
  }
  lines.push('');
  lines.push(chalk.bold('  What this report cannot see:'));
  for (const limit of report.limits) {
    lines.push(chalk.gray('    - ' + limit));
  }
  return lines.join('\n');
}

/**
 * mantior discover --org <org>
 *
 * Lists the organization's repositories through the REST repositories API,
 * scans candidates with the existing call-site scanner - in the language a
 * recognized root manifest names, or with the regex fallback (language
 * "unknown", low confidence) when no root manifest is recognized - prints the
 * blast-radius report and offers to add the discovered consumers to
 * mantior.yaml. Read-only unless --write (or a confirmed prompt) rewrites the
 * config file.
 */
export async function discoverCommand(
  options: DiscoverCliOptions,
  deps: DiscoverCommandDeps = {},
): Promise<DiscoverCliReport> {
  const log =
    deps.log ??
    ((line: string): void => {
      console.log(line);
    });
  const org = (options.org ?? '').trim();
  if (org === '' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(org)) {
    throw new Error(
      '--org <org> is required and must be a GitHub organization name (letters, digits, ".", "_" or "-").',
    );
  }
  const requestedPlatform = (options.platform ?? 'github').trim().toLowerCase();
  if (requestedPlatform !== 'github') {
    throw new Error(
      'Organization discovery supports --platform github today (requested "' +
        requestedPlatform +
        '").',
    );
  }
  const isJson = options.json === true;
  const configPath = resolve(options.config || process.env.MANTIOR_CONFIG || 'mantior.yaml');
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(configPath);
  } catch (error) {
    throw new Error('Could not load ' + configPath + ': ' + errorMessage(error));
  }
  const compare =
    deps.compare ??
    ((reference: string, spec: string): Promise<BreakingChange[]> =>
      new DiffEngine().compare(reference, spec));
  let changes: BreakingChange[];
  try {
    changes = await compare(config.api.reference_url, config.api.spec);
  } catch (error) {
    throw new Error('Could not compute the API diff: ' + errorMessage(error));
  }

  const warnings: string[] = [];
  const searchableChanges = changes.filter(isSearchableChange).length;
  let client = deps.client;
  if (searchableChanges > 0 && client === undefined) {
    client = createOrganizationDiscoveryClient('github', config.security);
  }
  const onProgress = isJson
    ? undefined
    : (message: string): void => {
        log(chalk.gray('  ... ' + message));
      };
  let report: DiscoverReport;
  try {
    report = await discoverOrganization(
      {
        org,
        changes,
        platform: 'github',
        configuredRepositories: config.consumers.map(consumer => consumer.repo),
        onProgress,
      },
      { client, cloner: deps.cloner, walker: deps.walker },
    );
  } catch (error) {
    throw new Error('Discovery on ' + org + ' failed: ' + errorMessage(error));
  }
  if (searchableChanges === 0) {
    warnings.push(
      'No scanner-searchable changes are in the API diff (searched: ' +
        SEARCHABLE_CHANGE_TYPES.join(', ') +
        '); no repositories were listed or scanned.',
    );
  }

  const consumersToAdd: DiscoveredConsumer[] = [];
  for (const repo of report.repositories) {
    if (repo.callSites.length === 0 || repo.configured || repo.language === undefined) {
      continue;
    }
    consumersToAdd.push({
      repo: repo.htmlUrl.replace(/\/+$/, '') + '.git',
      branch: repo.defaultBranch,
      language: repo.language,
      platform: 'github',
    });
  }

  if (!isJson) {
    log(formatDiscoverReport(report, warnings, consumersToAdd));
  }

  const isTTY = deps.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  let accepted = options.write === true;
  if (!accepted && !isJson && isTTY && consumersToAdd.length > 0) {
    const confirm = deps.confirm ?? askConfirm;
    accepted = await confirm(
      'Add ' +
        String(consumersToAdd.length) +
        ' discovered consumer(s) to ' +
        configPath +
        '? [y/N] ',
    );
  }
  let writeResult: DiscoverWriteResult | null = null;
  if (accepted) {
    if (consumersToAdd.length === 0) {
      writeResult = { performed: false, path: configPath, added: 0, existing: 0 };
      if (!isJson) {
        log(chalk.gray('  No new consumers to add; mantior.yaml is unchanged.'));
      }
    } else {
      const merged = mergeOrThrow(readFileSync(configPath, 'utf8'), consumersToAdd);
      const writer =
        deps.writeConfig ??
        ((path: string, yaml: string): void => {
          writeFileSync(path, yaml, 'utf8');
        });
      writer(configPath, merged.yaml);
      writeResult = {
        performed: merged.added.length > 0,
        path: configPath,
        added: merged.added.length,
        existing: merged.existing.length,
      };
      if (!isJson) {
        log(
          chalk.green(
            '  ✅ Added ' +
              String(merged.added.length) +
              ' consumer(s) to ' +
              configPath +
              (merged.existing.length > 0
                ? ' (' + String(merged.existing.length) + ' already present)'
                : '') +
              '.',
          ),
        );
        log(
          chalk.gray(
            '     mantior.yaml was rewritten from its parsed YAML; comments are not preserved.',
          ),
        );
      }
    }
  } else if (!isJson && consumersToAdd.length > 0) {
    log(
      chalk.gray(
        '  Run mantior discover --org ' +
          org +
          ' --write to add the ' +
          String(consumersToAdd.length) +
          ' discovered consumer(s) to mantior.yaml.',
      ),
    );
  }

  const cliReport: DiscoverCliReport = {
    ...report,
    configPath,
    consumersToAdd,
    warnings,
    write: writeResult,
  };
  if (isJson) {
    log(JSON.stringify(cliReport, null, 2));
  }
  return cliReport;
}
