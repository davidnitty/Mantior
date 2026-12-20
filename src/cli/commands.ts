import { execSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

import chalk from 'chalk';
import { type Command } from 'commander';

import { loadConfig } from '../config/loader';
import { ConfigWatcher } from '../config/watcher';
import { formatCost, formatHours } from '../economics/migration-tax';
import { startHealthServer } from '../health-server';
import { Orchestrator } from '../orchestrator';
import { MantiorDatabase } from '../state/database';
import {
  MigrationService,
  type HeadVerificationResult,
  type VerificationReport,
} from '../verification/service';
import { getVersion } from '../version';

import { autonomyCommand } from './autonomy-command';
import { discoverCommand, type DiscoverCliOptions } from './discover-command';
import { logsCommand } from './logs-command';
import { rollbackCommand } from './rollback-command';
import { statusCommand } from './status-command';

// ──────────────────────────────────────────────
// GLOBAL OPTIONS
// ──────────────────────────────────────────────

export function setupGlobalCommands(program: Command): void {
  program
    .name('mantior')
    .description('🛡️ Guardians of Your API Evolution.')
    .version(getVersion())
    .option('-v, --verbose', 'Enable verbose logging');
  // NOTE: `--config` / `--json` live on the subcommands only — duplicating them
  // on the root makes commander shadow the subcommand flags (validate/scan were
  // silently reading the default config instead of `-c <path>`).
}

interface InitOptions {
  force?: boolean;
}

export function setupInitCommand(program: Command): void {
  program
    .command('init')
    .description('Generate a sample mantior.yaml configuration file')
    .option('-f, --force', 'Overwrite existing config')
    .action((options: InitOptions) => {
      const configPath = resolve(process.cwd(), 'mantior.yaml');

      if (existsSync(configPath) && !options.force) {
        console.log(chalk.yellow('⚠️  mantior.yaml already exists. Use --force to overwrite.'));
        return;
      }

      // Detect the git remote to suggest a consumer repo URL.
      let gitRemote = '';
      try {
        gitRemote = execSync('git config --get remote.origin.url', {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        // Not a git repo — fine, use the example URL.
      }
      const consumerRepo =
        gitRemote !== ''
          ? gitRemote.replace(/\.git$/, '') + '.git'
          : 'https://github.com/your-org/consumer-repo.git';
      const apiBase =
        gitRemote !== ''
          ? 'https://api.myapi.com/v1/openapi.json'
          : 'https://api.example.com/v1/openapi.json';

      const sampleConfig = `# 🛡️ Mantior Configuration
# ────────────────────────────
# Generated: ${new Date().toISOString()}

api:
  name: "My API"
  spec: ./specs/api-v2.yaml
  reference_url: "${apiBase}"

consumers:
  - repo: "${consumerRepo}"
    branch: "main"
    language: "typescript"

security:
  github_token: \${GITHUB_TOKEN}
  gitlab_token: \${GITLAB_TOKEN}

rules:
  auto_pr: true
  default_reviewer: "@api-team"
  pr_labels: ["dependencies", "mantior"]

economics:
  # Engineering hours one consumer migration costs by hand.
  estimated_hours_per_fix: 4
  # Fully-loaded hourly cost of one engineer (used for the migration tax estimate).
  engineer_hourly_cost: 100
  currency: "USD"

verification:
  # Open a tracking Issue on the consumer repository for each migration PR.
  # The Issue closes only after a post-merge re-scan confirms every call site is gone.
  issue_tracking: true

mappings:
  - old_path: "response.body.old_field"
    new_path: "response.body.new_field"

notifications:
  slack_webhook: \${SLACK_WEBHOOK}
`;

      writeFileSync(configPath, sampleConfig, 'utf8');
      console.log(chalk.green('✅ Created mantior.yaml'));
      console.log(chalk.gray('\n  Next steps:'));
      console.log(chalk.gray('  1. Edit mantior.yaml with your API details'));
      console.log(chalk.gray('  2. Create ./specs/ directory and add your OpenAPI specs'));
      console.log(chalk.gray('  3. Set GITHUB_TOKEN in .env'));
      console.log(chalk.gray('  4. Run: mantior scan'));
    });
}

interface ValidateOptions {
  config?: string;
  json?: boolean;
}

interface ValidationReport {
  ok: boolean;
  path: string;
  config: {
    api: string;
    consumers: number;
    mappings: number;
    spec: string;
    specExists: boolean;
  } | null;
  errors: Array<{ path: string; message: string }>;
  warnings: string[];
}

export function setupValidateCommand(program: Command): void {
  program
    .command('validate')
    .description('Validate your mantior.yaml configuration')
    .option('-c, --config <path>', 'Path to config file')
    .option('--json', 'Output the result as JSON')
    .action((options: ValidateOptions) => {
      const configPath = options.config || process.env.MANTIOR_CONFIG || 'mantior.yaml';
      const absolutePath = resolve(process.cwd(), configPath);
      const json = options.json === true;

      const report: ValidationReport = {
        ok: false,
        path: absolutePath,
        config: null,
        errors: [],
        warnings: [],
      };

      if (!existsSync(absolutePath)) {
        report.errors.push({ path: '(root)', message: `Config file not found: ${absolutePath}` });
        emitValidationReport(report, json, absolutePath);
        return;
      }

      try {
        const config = loadConfig(absolutePath);

        if (!config.security.github_token && !process.env.GITHUB_TOKEN) {
          report.warnings.push('GITHUB_TOKEN is not set - any scan needing GitHub will fail');
        }
        if (config.consumers.length === 0) {
          report.warnings.push('No consumers configured - "mantior scan" will report zero changes');
        }

        const specPath = config.api.spec;
        const specExists = existsSync(
          /^https?:\/\//.test(specPath) ? specPath : resolve(process.cwd(), specPath),
        );
        if (!specExists) {
          report.warnings.push(`Spec file does not exist: ${specPath}`);
        }

        report.ok = true;
        report.config = {
          api: config.api.name,
          consumers: config.consumers.length,
          mappings: config.mappings.length,
          spec: config.api.spec,
          specExists,
        };
        emitValidationReport(report, json, absolutePath);
      } catch (error) {
        report.errors.push({
          path: 'config',
          message: error instanceof Error ? error.message : String(error),
        });
        emitValidationReport(report, json, absolutePath);
      }
    });
}

function emitValidationReport(report: ValidationReport, json: boolean, absolutePath: string): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      process.exit(1);
    }
    return;
  }

  if (report.errors.length > 0) {
    console.log(chalk.red('❌ Config validation failed:'));
    console.log(chalk.gray(`  Path: ${absolutePath}`));
    for (const err of report.errors) {
      console.log(chalk.red(`  • ${err.path}: ${err.message}`));
    }
    process.exit(1);
  }

  console.log(chalk.green('✅ Config is valid!'));
  console.log(chalk.gray(`  Path:      ${absolutePath}`));
  if (report.config) {
    console.log(chalk.gray(`  API:       ${report.config.api}`));
    console.log(chalk.gray(`  Consumers: ${report.config.consumers}`));
    console.log(chalk.gray(`  Mappings:  ${report.config.mappings}`));
    console.log(chalk.gray(`  Spec:      ${report.config.spec}`));
  }
  if (report.warnings.length > 0) {
    for (const warning of report.warnings) {
      console.log(chalk.yellow(`  ⚠️  ${warning}`));
    }
  }
}

/**
 * In --json mode stdout must stay machine-readable, so human-facing chatter
 * is routed to stderr instead of being mixed into the JSON payload.
 */
function output(options: { json?: boolean }, message: string): void {
  if (options.json) {
    console.error(message);
    return;
  }
  console.log(message);
}

interface ScanOptions {
  config?: string;
  json?: boolean;
}

export function setupScanCommand(program: Command): void {
  program
    .command('scan')
    .description('Scan for breaking changes without applying fixes')
    .option('-c, --config <path>', 'Path to config file')
    .option('--json', 'Output results in JSON format')
    .action(async (options: ScanOptions) => {
      const configPath = options.config || process.env.MANTIOR_CONFIG || 'mantior.yaml';
      output(options, chalk.blue('🔍 Mantior Scanning...\n'));

      try {
        const config = loadConfig(configPath);
        const { DiffEngine } = await import('../diff/engine');
        const engine = new DiffEngine();
        const changes = await engine.compare(config.api.reference_url, config.api.spec);

        if (options.json) {
          console.log(
            JSON.stringify(
              {
                changes,
                summary: {
                  total: changes.length,
                  breaking: changes.filter(change => change.severity === 'breaking').length,
                  risky: changes.filter(change => change.severity === 'risky').length,
                },
              },
              null,
              2,
            ),
          );
          return;
        }

        if (changes.length === 0) {
          console.log(chalk.green('✅ No breaking changes detected!'));
          return;
        }

        const breaking = changes.filter(change => change.severity === 'breaking');
        const risky = changes.filter(change => change.severity === 'risky');
        console.log(chalk.yellow(`⚠️  Found ${changes.length} changes:\n`));

        if (breaking.length > 0) {
          console.log(chalk.red(`  🔴 Breaking (${breaking.length}):`));
          breaking.forEach((change, index) => {
            console.log(chalk.red(`    ${index + 1}. ${change.message}`));
          });
          if (breaking.length > 0) {
            console.log('');
          }
        }

        if (risky.length > 0) {
          console.log(chalk.yellow(`  🟡 Risky (${risky.length}):`));
          risky.forEach((change, index) => {
            console.log(chalk.yellow(`    ${index + 1}. ${change.message}`));
          });
          console.log('');
        }

        console.log(chalk.gray('\n  Run "mantior fix" to automatically fix these changes.'));
      } catch (error) {
        console.log(chalk.red('❌ Scan failed:'));
        console.log(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
        process.exit(1);
      }
    });
}

export function setupDiscoverCommand(program: Command): void {
  program
    .command('discover')
    .description(
      'Discover consumer repositories in a GitHub organization and report API call sites',
    )
    .requiredOption('--org <org>', 'GitHub organization to list repositories from')
    .option('-c, --config <path>', 'Path to config file')
    .option('--platform <platform>', 'Platform to discover on (github)', 'github')
    .option('--json', 'Output results in JSON format')
    .option('--write', 'Add discovered consumers to mantior.yaml without prompting')
    .action(async (options: DiscoverCliOptions) => {
      try {
        await discoverCommand(options);
      } catch (error) {
        console.log(chalk.red('❌ Discovery failed:'));
        console.log(chalk.red('  ' + (error instanceof Error ? error.message : String(error))));
        process.exit(1);
      }
    });
}

interface FixOptions {
  config?: string;
  dryRun?: boolean;
  pr?: boolean;
  json?: boolean;
}

export function setupFixCommand(program: Command): void {
  program
    .command('fix')
    .description('Scan and automatically fix breaking changes (opens PRs)')
    .option('-c, --config <path>', 'Path to config file')
    .option('--dry-run', 'Show what would be fixed without actually fixing')
    .option('--no-pr', 'Apply fixes locally but do NOT open PRs')
    .option('--json', 'Output results in JSON format')
    .action(async (options: FixOptions) => {
      const configPath = options.config || process.env.MANTIOR_CONFIG || 'mantior.yaml';
      const noPr = options.pr === false; // commander: --no-pr sets pr=false
      const dryRun = options.dryRun ?? false;

      output(options, chalk.blue('\n   🛡️  MANTIOR'));
      output(options, chalk.gray('   Guardians of Your API Evolution.\n'));

      try {
        if (!process.env.GITHUB_TOKEN && !options.dryRun) {
          console.log(chalk.yellow('⚠️  GITHUB_TOKEN not set. Use --dry-run or set it in .env.'));
          console.log(chalk.gray('  See: https://github.com/settings/tokens'));
          process.exit(1);
        }

        const config = loadConfig(configPath);
        output(options, chalk.gray(`📋 API: ${config.api.name}`));
        output(options, chalk.gray(`📦 Consumers: ${config.consumers.length}`));

        if (dryRun) {
          output(
            options,
            chalk.yellow(
              '\n🧪 DRY RUN MODE – fixes are simulated and validated; no PRs will be opened.\n',
            ),
          );
        }
        if (noPr) {
          output(
            options,
            chalk.yellow(
              '\n🚫 PRs disabled --no-pr – fixes are applied and validated in the clone; no PRs will be opened.\n',
            ),
          );
        }

        const orchestrator = new Orchestrator(process.env.SLACK_WEBHOOK);
        const result = await orchestrator.run(configPath, { dryRun: dryRun || noPr });

        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        console.log(chalk.green('\n✅ Scan completed!'));
        console.log(chalk.gray(`  Duration: ${result.durationSec.toFixed(1)}s`));
        console.log(chalk.gray(`  Changes: ${result.changesDetected}`));
        console.log(chalk.gray(`  PRs Opened: ${result.prsOpened}`));
        console.log(chalk.gray(`  Manual Interventions: ${result.manualInterventions}`));
        if (result.migrationRisk) {
          console.log(
            chalk.gray(
              `  Migration risk score: ${result.migrationRisk.score}/100 (${result.migrationRisk.band})`,
            ),
          );
        }
        if (result.migrationTax && result.migrationTax.repositories > 0) {
          console.log(
            chalk.gray(
              `  Migration tax (proposed): ${formatHours(result.migrationTax.hours)} (${formatCost(result.migrationTax.cost, result.migrationTax.currency)}) - verified only after the merged PR is re-scanned`,
            ),
          );
        }
        if ((result.changesRequiringReview ?? 0) > 0) {
          console.log(
            chalk.yellow(`  Changes held back for a human: ${result.changesRequiringReview}`),
          );
        }
        if (result.dryRun) {
          console.log(chalk.yellow('\n🧪 Dry-run simulation:'));
          console.log(chalk.gray(`  Consumers simulated: ${result.dryRun.consumers}`));
          console.log(
            chalk.gray(`  Files that would change: ${result.dryRun.changedFiles.length}`),
          );
          for (const file of result.dryRun.changedFiles.slice(0, 10)) {
            console.log(chalk.gray(`    - ${file}`));
          }
          if (result.dryRun.changedFiles.length > 10) {
            console.log(chalk.gray(`    ... and ${result.dryRun.changedFiles.length - 10} more`));
          }
          console.log(chalk.gray(`  Highest risk: ${result.dryRun.risk}`));
          for (const warning of result.dryRun.warnings) {
            console.log(chalk.yellow(`  ${warning}`));
          }
        }
        if (result.workflowId) {
          console.log(chalk.gray(`  Workflow: ${result.workflowId}`));
        }
        if (result.errorsCount > 0) {
          console.log(chalk.yellow(`  Errors: ${result.errorsCount}`));
        }

        const db = MantiorDatabase.getInstance();
        const latestScan = db.getLatestScan();
        if (latestScan) {
          console.log(chalk.gray(`  Scan #${latestScan.id} recorded at ${latestScan.timestamp}`));
        }
      } catch (error) {
        console.log(chalk.red('❌ Fix failed:'));
        console.log(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
        if (error instanceof Error && error.stack) {
          console.log(chalk.gray(`\n  ${error.stack.slice(0, 500)}...`));
        }
        process.exit(1);
      }
    });
}

interface VerifyOptions {
  config?: string;
  repo?: string;
  pr?: string;
  sha?: string;
  json?: boolean;
}

export function setupVerifyCommand(program: Command): void {
  program
    .command('verify')
    .description('Re-scan migrations after merge (HEAD re-check) and update verification states')
    .option('-c, --config <path>', 'Path to config file')
    .option('--repo <slug>', 'Only verify migrations of this repository (owner/repo)')
    .option(
      '--pr <number>',
      'Verify one merged pull request instead of the HEAD re-check (needs --repo)',
    )
    .option('--sha <sha>', 'The merge commit SHA for --pr (looked up when omitted)')
    .option('--json', 'Output results in JSON format')
    .action(async (options: VerifyOptions) => {
      const configPath = options.config || process.env.MANTIOR_CONFIG || 'mantior.yaml';
      try {
        const security = loadConfig(configPath).security;
        const db = MantiorDatabase.getInstance();
        const service = new MigrationService({ db });

        if (options.pr !== undefined) {
          if (options.repo === undefined) {
            console.error(chalk.red('--pr requires --repo <owner/repo>'));
            process.exit(1);
          }
          const prNumber = Number.parseInt(options.pr, 10);
          if (!Number.isInteger(prNumber)) {
            console.error(chalk.red('--pr must be a pull request number'));
            process.exit(1);
          }
          const report = await service.verifyMerged(options.repo, prNumber, options.sha, security);
          if (options.json) {
            console.log(JSON.stringify(report ?? null, null, 2));
            return;
          }
          if (report === undefined) {
            console.log(
              chalk.yellow(
                'No tracked migration for ' + options.repo + '#' + String(prNumber) + '.',
              ),
            );
            return;
          }
          printVerificationReport(report);
          return;
        }

        const repos =
          options.repo !== undefined
            ? [options.repo]
            : [...new Set(db.listMigrations().map(migration => migration.repo_slug))];
        if (repos.length === 0) {
          console.log(
            options.json
              ? JSON.stringify({ repositories: [] }, null, 2)
              : chalk.gray('No tracked migrations to verify yet.'),
          );
          return;
        }

        const results: HeadVerificationResult[] = [];
        for (const repo of repos) {
          results.push(await service.verifyHead(repo, security));
        }
        if (options.json) {
          console.log(JSON.stringify({ repositories: results }, null, 2));
          return;
        }
        for (const result of results) {
          const at = result.sha === undefined ? '' : ' @ ' + result.sha.slice(0, 12);
          console.log(chalk.blue('\n🔁 ' + result.repoSlug + at));
          if (result.migrations.length === 0) {
            console.log(chalk.gray('  No settled migrations to re-check.'));
            continue;
          }
          for (const report of result.migrations) {
            printVerificationReport(report, '  ');
          }
        }
      } catch (error) {
        console.log(
          chalk.red(
            'Verification failed: ' + (error instanceof Error ? error.message : String(error)),
          ),
        );
        process.exit(1);
      }
    });
}

function printVerificationReport(report: VerificationReport, indent = ''): void {
  const color =
    report.state === 'verified'
      ? chalk.green
      : report.state === 'regression'
        ? chalk.red
        : chalk.yellow;
  console.log(color(indent + 'PR #' + String(report.prNumber) + ': ' + report.state));
  console.log(
    chalk.gray(
      indent +
        '  verified ' +
        String(report.verified) +
        ' · partial ' +
        String(report.partial) +
        ' · regression ' +
        String(report.regression) +
        ' · unverifiable ' +
        String(report.unverifiable) +
        ' · detected ' +
        String(report.detected),
    ),
  );
  if (report.observationHealth !== 'fresh') {
    console.log(
      chalk.yellow(
        indent +
          '  observation ' +
          report.observationHealth +
          ' (' +
          String(report.consecutiveFailures) +
          ' consecutive failure' +
          (report.consecutiveFailures === 1 ? '' : 's') +
          ')' +
          (report.lastSuccessfulScanAt === undefined
            ? ''
            : ' · last successful scan ' + report.lastSuccessfulScanAt),
      ),
    );
  }
  if (report.detail !== undefined) {
    console.log(chalk.gray(indent + '  ' + report.detail));
  }
  for (const site of report.remaining.slice(0, 10)) {
    const location =
      site.line === undefined ? site.filePath : site.filePath + ':' + String(site.line);
    console.log(chalk.gray(indent + '  - ' + location + ' (' + site.state + ') ' + site.target));
  }
  if (report.issueUrl !== undefined) {
    console.log(chalk.gray(indent + '  Issue: ' + report.issueUrl));
  }
}

export function setupStatusCommand(program: Command): void {
  program
    .command('status')
    .description('Show current Mantior status and historical metrics')
    .option('--json', 'Output in JSON format')
    .action((options: { json?: boolean }) => {
      void statusCommand(options);
    });
}

interface LogsOptions {
  tail?: number;
  json?: boolean;
}

export function setupLogsCommand(program: Command): void {
  program
    .command('logs')
    .description('Show recent Mantior logs')
    .option('-n, --tail <number>', 'Number of lines to show', '50')
    .option('--json', 'Output in JSON format')
    .action((options: LogsOptions) => {
      const tail = Number.parseInt(options.tail === undefined ? '50' : String(options.tail), 10);
      void logsCommand({ tail: Number.isInteger(tail) ? tail : 50, json: options.json });
    });
}

interface AutonomyOptions {
  list?: boolean;
  get?: string;
  set?: string;
  export?: string;
  logs?: boolean;
  tail?: number;
}

export function setupAutonomyCommand(program: Command): void {
  program
    .command('autonomy')
    .description('Manage autonomy levels and permissions')
    .option('--list', 'List current autonomy configuration')
    .option('--get <key>', 'Get a specific configuration value')
    .option('--set <level>', 'Set autonomy level (1-5)')
    .option('--export <file>', 'Export an autonomy report (JSON)')
    .option('--logs', 'Show recent autonomy decisions')
    .option('--tail <number>', 'Number of decision log rows', '20')
    .action((options: AutonomyOptions) => {
      const tail = Number.parseInt(options.tail === undefined ? '20' : String(options.tail), 10);
      void autonomyCommand({
        list: options.list,
        get: options.get,
        set: options.set,
        export: options.export,
        logs: options.logs,
        tail: Number.isInteger(tail) ? tail : 20,
      });
    });
}

interface ServerOptions {
  port?: string;
  watch?: boolean;
}

interface RollbackOptions {
  config?: string;
  scan?: string;
  pr?: string;
  repo?: string;
  dryRun?: boolean;
  json?: boolean;
}

export function setupRollbackCommand(program: Command): void {
  program
    .command('rollback')
    .description('Undo the pull requests Mantior opened (close them, or revert a merged one)')
    .option('-c, --config <path>', 'Path to config file (used for the platform tokens)')
    .option('--scan <id>', 'Scan whose pull requests to roll back (defaults to the latest)')
    .option('--pr <number>', 'Roll back a single pull request')
    .option('--repo <owner/name>', 'Only pull requests for this repository')
    .option('--dry-run', 'Show what would happen without changing anything')
    .option('--json', 'Output results in JSON format')
    .action(async (options: RollbackOptions) => {
      try {
        const report = await rollbackCommand(options);
        if (options.json) {
          console.log(JSON.stringify(report, null, 2));
        }
      } catch (error) {
        console.log(chalk.red('❌ Rollback failed:'));
        console.log(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
        process.exit(1);
      }
    });
}

export function setupServerCommand(program: Command): void {
  program
    .command('server')
    .description('Run Mantior as a background server with webhooks')
    .option('-p, --port <number>', 'Port for health/metrics server', '8080')
    .option('--watch', 'Watch mantior.yaml for changes and reload without restarting')
    .action((options: ServerOptions) => {
      const port = Number.parseInt(options.port ?? process.env.HEALTH_PORT ?? '8080', 10);
      const watch = options.watch ?? false;
      console.log(
        chalk.blue(
          `🛡️  Mantior Server starting on port ${port}...${watch ? ' (watching config)' : ''}`,
        ),
      );

      startHealthServer(port);
      console.log(chalk.green('✅ Mantior Server running'));
      console.log(chalk.gray(`  Health:    http://localhost:${port}/health`));
      console.log(chalk.gray(`  Metrics:   http://localhost:${port}/metrics`));
      console.log(chalk.gray(`  Webhook:   http://localhost:${port}/webhook`));

      let watcher: ConfigWatcher | null = null;
      if (watch) {
        watcher = new ConfigWatcher();
        watcher.on('reload', event => {
          console.log(
            chalk.green(
              `\n  ⟳ Config reloaded: api=${event.config?.api.name ?? '?'}, consumers=${event.config?.consumers.length ?? 0}`,
            ),
          );
        });
        watcher.on('invalid', event => {
          console.log(
            chalk.yellow(
              `\n  ✗ Config reload rejected (${event.errors.length} issue${event.errors.length === 1 ? '' : 's'}); keeping previous config:`,
            ),
          );
          for (const err of event.errors) {
            console.log(chalk.yellow(`      - ${err.path}: ${err.message}`));
          }
        });
        watcher.on('stopped', info => {
          console.log(chalk.gray(`\n  ⓘ Config watcher stopped (${info.reason}).`));
        });
        watcher.start();
        if (watcher.currentConfig) {
          console.log(
            chalk.gray(
              `  Watching:   ${process.env.MANTIOR_CONFIG ?? 'mantior.yaml'} (initial: api=${watcher.currentConfig.api.name}, consumers=${watcher.currentConfig.consumers.length})`,
            ),
          );
        } else {
          console.log(
            chalk.yellow('  Watching:   (initial read failed; waiting for a valid edit)'),
          );
        }
      }
      console.log(chalk.gray('\n  Press Ctrl+C to stop.\n'));

      const shutdown = (): void => {
        watcher?.stop();
        console.log(chalk.gray('\n  Stopping Mantior server.'));
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });
}
