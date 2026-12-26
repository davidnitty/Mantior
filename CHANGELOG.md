# Changelog

All notable changes to Ripplefix are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Renamed from Mantior to Ripplefix (breaking for the new names, with compatibility fallbacks).** The package is now `ripplefix`, the CLI `ripplefix` (the `mantior` binary stays as an alias), the config file `ripplefix.yaml`, the state database `~/.ripplefix/ripplefix.db`, the environment variables `RIPPLEFIX_*` (`RIPPLEFIX_CONFIG`, `RIPPLEFIX_MAX_COST_*`, `RIPPLEFIX_COST_ALERT_THRESHOLD`, `RIPPLEFIX_FIXTURE_ORG`), the Prometheus metric prefix `ripplefix_*`, PR/Issue markers `[Ripplefix]`, branch prefix `ripplefix/auto-fix-*`, and the default PR label `ripplefix`. Existing installs keep working: `mantior.yaml` and `MANTIOR_CONFIG` / `MANTIOR_*` are read with a deprecation warning, and the first run copies `~/.mantior/mantior.db` (plus WAL/SHM sidecars) to `~/.ripplefix/ripplefix.db` without overwriting an existing Ripplefix database or deleting the old file. The GitHub repository, npm package, Docker image, fixture organization and GitHub App are renamed to `davidnitty/Ripplefix`, `ripplefix`, `ghcr.io/davidnitty/ripplefix/ripplefix`, `ripplefix-labs` and `ripplefix-verify`. Dashboards or scripts that query `mantior_*` metrics or the old file names need updating.

## [1.6.2] - 2026-12-21

### Changed

- **`ripplefix discover --org` scans repositories without a recognized root manifest instead of skipping them.** A manifest-less repository was previously dropped with `skipReason: no_manifest` before any scan, hiding call sites in repositories such as vanilla JavaScript sites without a `package.json`. It is now scanned with the regex fallback and reported with `language: "unknown"`, `scanner: "regex"` and `confidence: "low"` (manifest-matched scans report `confidence: "high"`); `no_manifest` is no longer a skip reason. Low-confidence results are flagged in the text report (`Low confidence: ...`, `(low confidence)` on clean and discovered-consumer entries) and its call sites are still offered as consumers with `language: unknown` so the operator decides. The regex fallback now also scans `mjs` and `cjs` modules (its extensions are listed in the report limits). The regex fallback and the Python scanner search only `property_removed` and `property_renamed` by property name and cannot locate `schema_renamed`, so a repository scanned by either whose only searchable changes are `schema_renamed` is reported `unverifiable`, never `clean`; a failed clone still stays `unverifiable` and an empty repository is still skipped as `empty`.

### Fixed

- **Deterministic fixer rewrites bare shorthand destructuring.** The rename regex only matched a property followed by `, ; . : = ) ]`, so `const { email } = response; return email;` left the destructuring binding behind while still renaming the reference to `return emailAddress;` - broken code and a `partial` verification instead of `verified`. A shorthand binding is followed by `}`, which is now in the lookahead, so the binding and its references are renamed together. The `ripplefix-labs/web-checkout` fixture seed is back to bare `const { email } = response;`.
- **`canPushDirectly` no longer turns a transient platform failure into "no push access".** A network error, timeout, rate limit (429, or a rate-limited 403 on GitHub) or 5xx during the push-permission probe used to be caught and returned as `false`, sending `ripplefix fix` down the fork fallback; on a private repository with forks disabled that ended in the misleading `Cannot open PR: no write access and cannot fork <owner>/<repo>`. GitHub now retries transient probe failures (3 attempts, backoff) and, if access still cannot be checked, fails the consumer with `Could not verify push access to <repo> on GitHub: <cause>`; only a definitive 403/404 from the permission endpoint returns `false`. GitLab, Bitbucket Cloud and Azure DevOps follow the same contract after `PlatformHttpClient`'s retries.

## [1.6.1] - 2026-12-20

### Fixed

- **`ripplefix discover --org` no longer misclassifies small repositories as empty.** GitHub calculates repository `size` lazily and in kilobytes, so small and freshly created repositories can report `size: 0` while containing commits and files; discovery treated `size === 0` as proof of emptiness and skipped them before cloning, missing their call sites. Repositories reported with `size: 0` are now cloned without `--branch` (a branch-named clone fails on a truly empty repository) and classified from the checkout: no root entries is reported as `empty`, otherwise manifest detection and scanning run normally.

## [1.6.0] - 2026-12-20

### Added

- **`ripplefix discover --org <org>`** - organization-scoped consumer onboarding. Lists the organization's repositories through the REST repositories API (5,000 requests/hour, paginated at 100 per page, no code-search ceiling), filters candidates by a recognized root manifest (package.json/tsconfig -> TypeScript/JavaScript, Python manifests -> Python, go.mod -> Go, Maven/Gradle -> Java, Gemfile -> Ruby), shallow-clones each candidate at its default branch and runs the existing call-site scanner for the searchable change types (`property_removed`, `property_renamed`, `schema_renamed`). The report separates `AST-confirmed` call sites from `regex fallback - review` matches, lists skipped repositories (archived, fork, disabled, empty, no manifest), reports repositories that cannot be inspected as `unverifiable` (never clean), and names what it cannot see (monorepo subdirectories, non-default branches, runtime traffic, unsupported languages). Repositories with call sites that are not yet in `ripplefix.yaml` are offered as consumers; `--write` (or a `y` answer at the TTY prompt) merges them into `ripplefix.yaml`, matching existing entries by normalized owner/name and disclosing that the YAML rewrite does not preserve comments. `--json` emits the full report including the write result. `--platform` is GitHub-only today.
- Python AST scanning availability is checked explicitly (`PythonASTWalker.isAvailable`, `ASTWalker.scannerAvailable`), so a missing local interpreter makes a Python repository unverifiable instead of silently returning zero call sites.

### Changed

- `PlatformClient` gains an optional `listOrganizationRepositories(org)` method; `GitHubClient` implements it via `octokit.repos.listForOrg` and `createOrganizationDiscoveryClient` in the platform registry is the read-only seam `ripplefix discover --org` uses.

## [1.5.1] - 2026-12-18

### Added

- **Observation health, separate from migration state** - the `migrations` table gains `observation_health` (`fresh | stale | unreachable`), `consecutive_failures` and `last_successful_scan_at` (additive migration; warm databases are upgraded and settled migrations get their clock backfilled from `updated_at`). A successful scan resets the counter, restores `fresh` and stamps `last_successful_scan_at`; transient failures escalate `fresh` (< 2) -> `stale` (2-4) -> `unreachable` (>= 5), and definitive access loss marks the migration `unreachable` immediately.
- **Verification health metrics** - `ripplefix_verification_observation_health{repo,state="fresh|stale|unreachable"}` and `ripplefix_verification_last_success_timestamp_seconds{repo}`, published alongside the funnel gauges. `ripplefix verify` includes `observationHealth`, `consecutiveFailures` and `lastSuccessfulScanAt` in JSON output and shows observation health in text output when it is not `fresh`.
- README Security section now lists the supply-chain guarantees (npm publish attestations and SLSA provenance v1 on published releases; multi-arch `linux/amd64` + `linux/arm64` GHCR images under one manifest digest across tags) and the complete least-privilege GitHub App permission set, including `issues: write`.

### Changed

- **Verification failures are classified before they touch code state** - `classifyFailure` splits clone, scan and lookup failures into `access_lost` (401/403/404, or git messages for authentication failure / repository not found) and `transient` (5xx, 429, timeouts, socket errors, scanner crashes). Only a successful scan or definitive access loss may change the migration state, its call sites or the tracking Issue; a transient failure records the failed attempt and degrades only observation health - no state demotion, no GitHub comment, no reopened Issue. A failed merge-SHA lookup with a transient error now leaves the migration at `merged_unverified` instead of flipping it to `unverifiable`.
- A tracking-Issue write failure caused by access loss now logs a hint naming the missing `issues: write` permission instead of failing silently.
- Rate-limited 403 responses (GitHub primary and secondary rate limits) are classified as `transient`, not `access_lost`, so throttling cannot demote migrations or reopen Issues.

### Fixed

- Transient observation failures no longer demote `verified` migrations to `unverifiable`, reopen closed tracking Issues, or flap the migration funnel gauges.
- The CHANGELOG keeps an `[Unreleased]` section permanently so changes are attributed continuously between releases.

## [1.5.0] - 2026-12-18

### Added

- **Migration graph in the pull request** - every migration PR now carries a Mermaid diagram: the API spec, the breaking change, the consumer repository and the call sites that still use it. `src/github/migration-graph.ts` builds it, and every label is sanitized so an untrusted repository name or path cannot break the diagram.
- **Migration risk score** - a 0-100 score for the run, computed from measured inputs only: blast radius (the consumer repositories that still call the changed API), call sites, breaking and risky change volume, the work left for a human and the fixer's confidence. The pull request lists every factor with its points, and names the inputs Ripplefix does not have yet (runtime traffic, test coverage, deprecation deadline) instead of counting them as zero.
- **Closed-loop verification** - when Ripplefix opens a migration PR it records the intent in SQLite (PR, breaking changes, and a line-independent fingerprint per proposed call site) and opens one tracking Issue on the consumer repository. On merge (`pull_request` webhook, `closed` + `merged`) Ripplefix fetches the merge commit by SHA in an ephemeral clone, re-scans it and marks the migration `verified`, `partial` or `unverifiable`; a PR closed without merging is `abandoned`. A clone or scan failure is `unverifiable` and never falls back to the default branch. Verification is read-only: it never edits code and never opens pull requests.
- **Per-call-site state machine** - `detected -> proposed -> merged_unverified -> verified` with `partial | regression | abandoned | unverifiable` branches (`src/verification/`). Fingerprints exclude line numbers and columns so a call site that merely moved is still the same call site, and include the change identity so two changes on one target never collapse. A migration with 12 call sites where 10 were fixed stays `partial` and its Issue stays open. Tracking Issues are deduplicated by fingerprint, and a shared Issue closes only when every linked migration is settled.
- **`ripplefix verify`** - re-scans the current HEAD of each consumer with settled migrations: a verified call site that reappears is a `regression` (Issue reopened), a partial or unverifiable site that is gone is promoted to `verified`, and a repository that can no longer be read becomes `unverifiable`. Options: `--repo`, `--pr` + `--sha` (verify one merged PR by hand), `--json`, `-c`.
- **Migration tax funnel metrics** - `ripplefix_migration_tax_hours_total{state="proposed|merged|verified"}`, `ripplefix_migration_tax_cost_total{state,currency}`, `ripplefix_migration_risk_score{repo}` (gauge: the last run's run-level score, stamped on each affected consumer repository), plus the database-derived gauges `ripplefix_migration_funnel_count{state}` and `ripplefix_migration_funnel_hours{state}` (`merged_unverified` maps to the `merged` label). Counters are cumulative attainment; gauges follow a regression out of `verified`.
- **`verification.issue_tracking`** config flag (default `true`) - set `false` to keep the lifecycle in SQLite without opening Issues.

### Changed

- **Migration tax wording is staged** - `ripplefix fix` prints "Migration tax (proposed)" and says it is verified only after the merged PR is re-scanned; the PR body section is "Migration Tax - Proposed" and states it is a proposal until the post-merge re-scan; the Warden sandbox verdict no longer calls a patch "verified".
- **Pre-release metric replacement** - the funnel metrics replace the phase-1 scalar `ripplefix_migration_tax_hours_total` / `ripplefix_migration_tax_cost_total` and the `ripplefix_migration_risk_score` histogram. None of the phase-1 metrics ever shipped in a release (v1.4.0 on npm predates the executive layer), so no published dashboard breaks.
- `ripplefix fix` prints the migration risk score and the proposed migration tax; `ripplefix fix --json` returns both in the result object. `ripplefix status` prints the migration funnel table and `ripplefix status --json` includes it as `migrationFunnel`.
- `RepoCloner` strips embedded credentials from clone URLs before logging them.

## [1.4.0] - 2026-12-16

### Added

- **Zod config schema** - `src/config/schema.ts` is the single source of truth for the shape of `ripplefix.yaml`. The TypeScript type, `ripplefix validate`, and `ConfigWatcher` all derive from it. Strict mode rejects unknown top-level keys; defaults are applied where the user omits them. The error report carries the failing field's dotted path.
- **`ripplefix validate --json`** - structured output: `ok`, `path`, `config` (api, consumers, mappings, spec), `errors[]` (with paths), `warnings[]`.
- **`ripplefix server --watch`** - polls `ripplefix.yaml`, validates on every change, keeps the last good config when an edit is invalid, and emits `reload` / `invalid` / `stopped` events. Invalid edits are logged with their field paths; a deleted file stops the watcher cleanly.

### Changed

- The hand-rolled section parsers in `src/config/loader.ts` were replaced by a single `validateConfig(document)` call. `RipplefixConfig` is now `z.infer<typeof RipplefixConfigSchema>`, so the loader and the runtime cannot disagree on what a config looks like.
- **npm publishing: Trusted Publisher configured, token fallback while npm/cli#9969 is open** - the publish workflow keeps `id-token: write` and provenance attestations and the package has a Trusted Publisher on npm, but the registry currently rejects OIDC token exchange for repositories created after 2026-07-15 (immutable subject claims, npm/cli#9969: `404 package not found`). Until npm ships a fix the publish job authenticates with the `NPM` secret's granular token. Bypass-2FA granular tokens with direct-publish rights expire on February 28, 2027, so the workflow returns to token-free OIDC once the registry bug is fixed.

## [1.3.0] - 2026-12-11

### Added

- **Azure DevOps** behind the `PlatformClient` seam - `src/platforms/azure-devops-client.ts`
  speaks the Git REST API of Azure DevOps Services and Azure DevOps Server: pull
  requests, branch creation and deletion, repository forks, and the pipeline status
  of the head commit. The organization and the project come from the repository URL
  (`https://dev.azure.com/{organization}/{project}/_git/{repository}`), so no extra
  configuration is needed beyond a token.
- `security.azure_devops_token` (or `AZURE_DEVOPS_TOKEN`), and
  `security.azure_devops_base_url` for an Azure DevOps Server install.
- `consumers[].platform: azuredevops` for a host Ripplefix cannot recognise.
- **Per-operation timeouts** - `src/safety/timeouts.ts` now runs the pipeline.
  Cloning a consumer, locating its call sites, fixing it, validating it and opening
  its pull request each run under a timeout. A timeout fails the consumer loudly and
  is audited; nothing hangs forever.
- **Per-scope rate limits** - `src/safety/rate-limit.ts` caps the pull requests one
  repository may receive, and the dashboard caps the approval actions one approver
  may make (the answer is 429, not silence).

### Changed

- The shared HTTP client learned a bearer token, which is how Azure DevOps
  authenticates a personal access token.
- `RepoRef` carries the organization a repository lives in, which the platforms
  scoped to one need.
- **Typed safety audit vocabulary** - `src/safety/audit.ts` is now an `AuditLogger`
  whose `action` is checked against the closed `SafetyAction` union at compile time.
  A misspelled action is a TypeScript error, not a silently unsearchable entry in the
  audit trail. Every safety module writes through it, so the trail has one vocabulary.
- **A unified validation report** - `src/validation/report.ts` is the only renderer
  of validation results. `src/github/pr-body-generator.ts` calls it, so a reviewer
  and a standalone report can never disagree about the table.
- **Agent decisions land in metrics** - every gate decision increments
  `ripplefix_agent_actions_total{action,level,outcome}`, observes the confidence in
  `ripplefix_agent_confidence`, and counts manual interventions by reason
  (`policy_denied`, `not_automatable`, `low_confidence`, `approval_required`,
  `autonomy_capped`) on `ripplefix_manual_interventions_total`. The autonomy dial itself
  is exposed on `ripplefix_autonomy_level`.
- **Platform HTTP instrumentation** - every call a `PlatformClient` makes is counted
  on `ripplefix_api_calls_total{connector,method}` and timed on
  `ripplefix_api_call_duration_seconds{connector,method}` by `instrumentPlatformClient`
  in `src/platforms/metrics.ts`. GitHub, GitLab, Bitbucket and Azure DevOps are all
  measured at the seam, so the labels are honest.
- **Runbook checklist on every PR** - the breaking-change runbook runs at the diff
  step; the manual steps become a checklist on the pull request, so the reviewer sees
  what is still expected of them.

### Removed

- The duplicate `src/safety/cost-control.ts`. The running cost controller is
  `src/cost-control.ts`; the idle twin only exported a second class with the same
  name.

### Fixed

- **A renamed property was reported as removed *and* renamed.** The fixer saw the
  removal first, scored the change as a removal, and asked a human for work the
  deterministic rule engine could do. A rename is now reported once, so the mapping
  in `ripplefix.yaml` is applied.
- **The dashboard never parsed a JSON body**, so `POST /api/approvals/:id/approve`
  could never see an approver and always answered 400 - an approval could not be
  granted at all.
- **A failed clone left its temp directory behind.**

## [1.2.0] - 2026-12-09

### Added

- **`ripplefix rollback`** - undoes the migration pull requests Ripplefix opened, from the CLI
  and without a config file. An open PR is closed and its branch deleted, a merged one
  gets a compensating PR that reverts the merge, a PR closed without merging is
  skipped. Every target is inspected before anything is touched, and a failed step
  unwinds the steps that already succeeded.
- **One platform seam** - `src/platforms/` puts every consumer repository behind a single
  `PlatformClient` contract, so the fix, the validation, the PR body and the rollback
  are identical on every platform. The platform is derived from the repository URL;
  `consumers[].platform` is only needed for a host Ripplefix cannot recognise.
- **GitHub Enterprise** - the same client against a self-hosted install
  (`security.github_base_url`).
- **GitLab** - merge requests instead of pull requests, project forks included, REST v4,
  self-hosted installs supported (`security.gitlab_base_url`).
- **Bitbucket Cloud** - pull requests via REST 2.0, Basic auth with an app password, CI
  waits on commit build statuses.
- **The target API's schema in the LLM prompt** - the fixer receives the schema of the
  endpoint the breaking change lands on (`src/knowledge/schema-context.ts`).
- **A single Prometheus registry** - `/metrics` and `/api/metrics` serve the same metrics,
  so a dashboard and an alert rule cannot drift apart.

### Changed

- **The safety layer is wired into the pipeline** instead of sitting next to it: agent
  permissions (capped in production), idempotency (a fix is never paid for twice) and a
  real `--dry-run` simulation that reports what would change without touching a file.
  The fix is written to the clone before the validation sandbox runs, so the verdict in
  the PR body is about the patched code.
- The PR deduplicator, the PR opener and the rollback run through the platform seam, so
  they work on GitLab and Bitbucket too.
- The `prs` table records the platform of every pull request, so a rollback can find the
  right client later.

### Removed

- The duplicate `src/tools/` modules, the old platform interface, the core barrel and the
  orphaned PR monitor - dead code that had two ways to do the same thing.

### Fixed

- **The LLM fix cache was keyed on file and line only**, so a fix produced for one
  schema change was reused for another on the same line. It now also keys on the change
  and on the target schema version.

## [1.1.0] - 2026-12-05

### Added

- **Policy gate** (`src/policy/gate.ts`) — one enforceable verdict per breaking change,
  merging the policy rules, the autonomy dial (per-change overrides + confidence
  thresholds) and the approval gates. A change the gate refuses is never applied to
  consumer code.
- **Workflow-driven pipeline** — every run is now a `WorkflowEngine` workflow with six
  ordered steps: `diff → gate → scan → fix → validate → pr`. Each step is observable
  through the dashboard and rolls back the ephemeral clones on failure.
- **`WorkflowEngine.runWorkflow()`** — awaitable entry point for callers that need the
  final context; `startWorkflow()` remains for event-driven use. Retained workflows are
  capped so the daemon cannot leak memory.
- **Approval queue** — approvals raised by a run are visible on the dashboard, with
  `/api/approvals`, `/api/approvals/history`, `/api/approvals/:id`,
  `/api/approvals/:id/approve` and `/api/approvals/:id/reject`.
- `/api/autonomy` — the enforced per-change decisions.
- **`ripplefix.selfcheck.yaml`** + a rewritten scan workflow, so Ripplefix scans its own
  fixture specs on every change to them and a regression in the differ fails CI.
- `CHANGELOG.md`.

### Changed

- The orchestrator is a workflow, not a single procedural method. The per-change autonomy
  decision is **enforced** rather than only written to the audit trail.
- The pull request body now lists the changes the gate held back, and states the real
  autonomy level instead of a hardcoded `4`.
- `ripplefix fix` prints how many changes need a human and the workflow id.
- The orchestrator's collaborators (database, autonomy manager, approval manager) are
  injectable, which is what makes the pipeline testable end to end.
- Logs are written to **stderr**, so `--json` output on stdout is pure JSON.

### Fixed

- **`configHash()`** threw on a missing config file, so a scan that failed *because* the
  config was missing could never be recorded.
- **`--json`** output was polluted by the CLI banner and by pino log lines, making it
  unparseable by machine consumers.
- The npm publish workflow referenced a secret named `NPM_TOKEN`; the repository secret is
  named `NPM`, so publishing could never have succeeded.
- The Docker publish workflow built `ghcr.io/davidnitty/Ripplefix/ripplefix` — an invalid
  image name, since registry paths must be lowercase. It also never tagged `:latest` for
  a release.
- The scan workflow called `ripplefix/action@v1`, an action that was never published, so
  it failed on every run.

## [1.0.0] - 2026-08-26

- Ripplefix v1: diff → scan → fix → validate → PR for REST/OpenAPIS and GraphQL consumers,
  with the 1–5 autonomy dial, LLM cost caps, the Warden validation sandbox, test-fixture
  remediation, verified GitHub webhooks, SQLite state and a Docker image.
