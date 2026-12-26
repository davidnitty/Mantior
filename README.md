# 🛡️ Ripplefix

**See your API's blast radius before you ship.** Ripplefix maps who still calls your changing API, opens the migration PRs, and verifies them after merge. Ship breaking changes with **verified API migrations** — not just merged PRs.

[![CI](https://github.com/davidnitty/Ripplefix/actions/workflows/ci.yml/badge.svg)](https://github.com/davidnitty/Ripplefix/actions/workflows/ci.yml)

> **Renamed from Mantior.** Ripplefix is the new name for Mantior: package `ripplefix`,
> CLI `ripplefix`, config `ripplefix.yaml`, state in `~/.ripplefix/ripplefix.db`, and
> `RIPPLEFIX_*` environment variables. Existing installs keep working: `mantior.yaml`,
> `MANTIOR_CONFIG` / `MANTIOR_*` and the `mantior` binary alias are still read with a
> deprecation warning, and the first run copies `~/.mantior/mantior.db` to
> `~/.ripplefix/ripplefix.db` (the old file is left in place). The repository is
> `davidnitty/Ripplefix`, the Docker image `ghcr.io/davidnitty/ripplefix/ripplefix`, the
> fixture organization `ripplefix-labs`, and the GitHub App `ripplefix-verify`.

## What It Does

Ripplefix compares the **live spec** of your API (`reference_url`) against the **new spec** you're shipping (`spec`), detects the breaking changes, scans every **consumer repository**, applies **deterministic fixes** (with an LLM fallback for complex cases), and opens **production-ready PRs** — before your customers ever break.

**Supported protocols** (set `api.protocol`):
- `rest` (default) — OpenAPI v1→v2: endpoint/schema/property/type/enum diffs
- `graphql` — SDL diff (type/field removal, renames, type changes, deprecations) and client scanning of `gql`/`graphql` tagged templates (Apollo, urql, Relay)

## Quick Start

```bash
# 1. Install
npm install -g ripplefix

# 2. Scaffold config
ripplefix init

# 3. Set your token
echo "GITHUB_TOKEN=ghp_xxx" > .env

# 4. Preview the damage (read-only)
ripplefix scan

# 5. Fix and open PRs
ripplefix fix

# 6. After PRs merge, re-scan the merged commit and update the tracking Issues
ripplefix verify

# 7. Monitor (scan stats + the migration funnel)
ripplefix status
```

Or with Docker:

```bash
docker run --rm \
  -v $(pwd)/ripplefix.yaml:/app/ripplefix.yaml \
  -v $(pwd)/specs:/app/specs \
  -e GITHUB_TOKEN=$GITHUB_TOKEN \
  ghcr.io/davidnitty/ripplefix/ripplefix:latest scan
```

## Commands

| Command | Purpose |
| :--- | :--- |
| `ripplefix init` | Generate a sample `ripplefix.yaml` |
| `ripplefix validate` | Validate your config |
| `ripplefix scan` | Find breaking changes (read-only) |
| `ripplefix discover --org <org>` | List an organization's repos, scan them for call sites (manifest-named language, or regex fallback with low confidence for manifest-less repos), and optionally add discovered consumers (`--json`, `--write`) |
| `ripplefix fix` | Fix + open PRs (`--dry-run`, `--no-pr`, `--json`) |
| `ripplefix verify` | Re-scan after merge: HEAD re-check and tracking-Issue update (`--repo`, `--pr`, `--sha`, `--json`) |
| `ripplefix status` | Historical metrics from SQLite + the migration funnel |
| `ripplefix logs` | Recent activity (`--tail N`, `--json`) |
| `ripplefix autonomy` | Set/view autonomy level 1–5 + decision audit (`--list`, `--set`, `--logs`, `--export`) |
| `ripplefix rollback` | Undo the PRs Ripplefix opened (`--dry-run`, `--scan`, `--pr`, `--repo`) |
| `ripplefix server` | Daemon: `/health`, `/metrics`, `/webhook` |

## Platforms

Ripplefix talks to the platform a consumer lives on through one seam, so the same
pipeline works everywhere:

| Platform | Status | What you need |
| :--- | :--- | :--- |
| GitHub | ✅ github.com | `security.github_token` (or `GITHUB_TOKEN`) |
| GitHub Enterprise | ✅ | the same token + `security.github_base_url` |
| GitLab | ✅ gitlab.com and self-hosted | `security.gitlab_token` (or `GITLAB_TOKEN`), `security.gitlab_base_url` when self-hosted |
| Bitbucket | ✅ Bitbucket Cloud | `security.bitbucket_token` + `security.bitbucket_username` (app passwords need both) |
| Azure DevOps | ✅ dev.azure.com and Server | `security.azure_devops_token` (or `AZURE_DEVOPS_TOKEN`), `security.azure_devops_base_url` for Server |

```yaml
security:
  github_token: ${GITHUB_TOKEN}
  gitlab_token: ${GITLAB_TOKEN}
  bitbucket_token: ${BITBUCKET_TOKEN}
  bitbucket_username: ${BITBUCKET_USERNAME}
  azure_devops_token: ${AZURE_DEVOPS_TOKEN}
  # A GitHub Enterprise install:
  github_base_url: https://github.acme.com
  # A self-hosted GitLab:
  gitlab_base_url: https://gitlab.acme.com
  # An Azure DevOps Server install:
  azure_devops_base_url: https://tfs.acme.com/DefaultCollection

consumers:
  - repo: https://gitlab.com/group/project.git
    branch: main
    language: typescript
    platform: gitlab   # only needed when the URL cannot be recognised
```

The platform is derived from the repository URL; `consumers[].platform` is only
needed for a host Ripplefix does not know. A GitLab consumer gets a merge request,
a GitHub or Azure DevOps one a pull request - everything else (the fix, the
validation sandbox, the PR body, the rollback) is identical.

Three platform differences are worth knowing, because Ripplefix says so instead of
pretending: Bitbucket Cloud pull requests have no labels, a declined Bitbucket
pull request cannot be reopened through the API, and Azure DevOps pull requests
have no labels either - their reviewers are Azure identities, so a reviewer
name that matches no identity is skipped.

## How the fixes work

1. **Diff engine** — OpenAPI v1→v2 comparison (endpoints, schemas, properties, types, enums, required fields) with rename heuristics + confidence scores, and a GraphQL SDL differ (type/field removal, renames, type changes) when `api.protocol` is `graphql`.
2. **Policy gate** — every detected change is judged before anything is touched: the policy rules, the autonomy level (with per-change overrides and confidence thresholds) and the approval gates decide whether the fixer may modify consumer code, whether a PR may be opened, and whether a human has to look at it. Hard refusals win, and anything held back is named in the PR body — never dropped silently.
3. **Scanner** — ts-morph AST walker (TS/JS) and a CPython `ast` walker; regex fallback for other languages.
4. **Fixer** — deterministic rule engine first (config `mappings`), then an OpenAI fallback gated on ≥ 70% confidence. LLM spend is guarded by hard cost caps (per-scan/day/month, persisted to SQLite), cost-aware model routing (cheapest capable model, budget-based downgrades), rate limiting, and response caching. Anything uncertain lands in a manual-review bucket — Ripplefix never guesses silently.
5. **Validation sandbox** — the consumer's own pipeline (install → type-check → test → build) runs against the patched clone inside a network-blackholed sandbox; the verdict is reported in the PR body.
6. **Test fixtures** — mocks and assertions for renamed fields are remediated alongside the source fixes, so the consumer's suite actually passes.
7. **PR opener** — direct branch with automatic fork fallback; deduplicated; labels + reviewers; PRs are always human-reviewed before merging (no auto-merge, by design).

## Autonomy

Ripplefix ships a 1–5 **autonomy dial** so you control how much it may change: **1 Observe** (monitor only) → **2 Recommend** (analyze, change nothing) → **3 Simulate** (fix in the isolated clone, no PRs) → **4 Execute with Approval** (PRs, default) → **5 Execute Automatically** (≥90% confidence, low-risk). Every decision is confidence-scored, **enforced** (a change the gate refuses is never applied) and written to an `autonomy_logs` audit trail:

```bash
ripplefix autonomy --list
ripplefix autonomy --set 4
ripplefix autonomy --logs --tail 20
ripplefix autonomy --export report.json
```

## Rolling back

Every migration PR Ripplefix opened is recorded, so a bad batch can be undone from
the CLI — no config file needed, only a GitHub token:

```bash
ripplefix rollback --dry-run          # what would happen
ripplefix rollback                    # undo the latest scan
ripplefix rollback --scan 12          # undo one scan
ripplefix rollback --pr 42            # undo a single pull request
ripplefix rollback --repo acme/web    # only one consumer
```

An **open** migration PR is closed and its branch deleted. A **merged** one gets a
compensating PR that reverts the merge commit — Ripplefix never merges anything
itself, so the undo is reviewed like every other change. A PR that was closed
without merging is skipped: nothing happened, nothing to undo.

The whole set is inspected before anything is touched, and if one step fails the
steps that already succeeded are undone again — a rollback never leaves half of the
work applied.

## Configuration

See `ripplefix.yaml` and [docs/index.md](docs/index.md) for the full reference. `${ENV_VAR}` values in the config are interpolated from the environment.

```yaml
api:
  name: "Payment Core API"
  spec: ./specs/payment-api-v2.yaml
  reference_url: "https://api.payment.io/v1/openapi.json"

consumers:
  - repo: "https://github.com/payment-corp/web-checkout.git"
    branch: "main"
    language: "typescript"

security:
  github_token: ${GITHUB_TOKEN}

rules:
  auto_pr: true
  default_reviewer: "@api-team"
  pr_labels: ["dependencies", "ripplefix"]

economics:
  estimated_hours_per_fix: 4      # hours one consumer migration costs by hand
  engineer_hourly_cost: 100       # fully-loaded hourly cost of one engineer
  currency: "USD"

verification:
  issue_tracking: true            # open a tracking Issue per migration PR (default)

mappings:
  - old_path: "response.body.amount"
    new_path: "response.body.amount_cents"
```

## The executive layer

Every migration pull request now answers the two questions a reviewer actually
asks: **how bad is this, and what does it save?**

- **Migration graph** - a Mermaid diagram in the pull request body: the API
  spec, the breaking change, the consumer repository and the call sites that
  still use it.
- **Migration risk score** - a 0-100 score built from measured inputs only:
  blast radius (the consumer repositories that still call the changed API),
  call sites, breaking and risky change volume, the work left for a human and
  the fixer's confidence. The pull request lists every factor and its points,
  and names the inputs Ripplefix does not have yet (runtime traffic, test
  coverage, deprecation deadline) instead of counting them as zero.
- **Migration tax, staged** - the engineering time and cost of the proposed
  migrations, from the `economics` block below. It is a funnel, not a claim:
  `proposed` when the PR opens, `merged` when it merges, `verified` only after
  a post-merge re-scan confirms every proposed call site is gone. The PR body
  and `ripplefix fix` label it **proposed**; `verified` is the number that counts.

`ripplefix fix` prints the risk score and the proposed tax, `ripplefix fix --json`
returns both, and the metrics are on `/metrics`:
`ripplefix_migration_risk_score{repo}` (gauge: the last run's run-level score,
stamped on each affected repository), `ripplefix_migration_tax_hours_total{state}` and
`ripplefix_migration_tax_cost_total{state,currency}` (cumulative attainment
of `proposed`, `merged`, `verified`), plus the database-derived gauges
`ripplefix_migration_funnel_count{state}` and
`ripplefix_migration_funnel_hours{state}`.

## The verification loop

Merged is not the same as correct. When Ripplefix opens a migration PR it records
the intent in SQLite: the pull request, the breaking changes, and a
**fingerprint** for every call site the PR proposes to remove (repository,
file, call kind, target, enclosing symbol, change identity — never the line
number, so a moved call site is still the same call site). A tracking Issue
opens on the consumer repository with the same call sites.

- **On merge** (`pull_request` webhook, `closed` + `merged`), Ripplefix fetches
  the **merge commit** by SHA in an ephemeral clone, re-scans it and checks
  every proposed fingerprint. If all are gone the migration is **verified**;
  if some remain it is **partial** and the Issue lists them. Definitive access
  loss (401/403/404, authentication failure, repository gone) makes it
  **unverifiable** — silence is never treated as success. The merge commit is
  never replaced by the default branch.
- **On demand** (`ripplefix verify`), Ripplefix re-scans the current `HEAD` of each
  consumer with settled migrations. A verified call site that reappears is a
  **regression** and reopens the Issue; a partial or unverifiable site that is
  gone is promoted to **verified**. Definitive access loss becomes
  **unverifiable** instead of staying advertised as clean.
- **Transient failures are an observation problem, not a code-state change.**
  A 5xx, a 429, a timeout or a crashed scanner says nothing about the code, so
  a transient failure never demotes a migration, never touches its call sites
  and never comments on or reopens the Issue. Instead it increments
  `consecutive_failures` and degrades **observation health**: `fresh` (0-1
  failures), `stale` (2-4) and `unreachable` (5+, or immediately on definitive
  access loss). A successful scan resets the counter, restores `fresh` and
  stamps `last_successful_scan_at`. The two axes are separate on purpose:
  "we could not observe this" is not the same claim as "this migration broke",
  and a flapping Issue on a customer's tracker is worse than saying so plainly.
- **On close without merge**, the migration is marked **abandoned**.
- The Issue closes only when every proposed call site is verified — a
  repository with 12 call sites where 10 were fixed stays **partial** — and a
  tracking Issue shared by overlapping PRs closes only when all of them are
  settled. Issues are deduplicated by fingerprint so a re-scan never floods
  the tracker.
- Verification is **read-only**: it clones, scans, updates the database and the
  Issue. It never edits code and never opens pull requests.

Set `verification.issue_tracking: false` in `ripplefix.yaml` to keep the
lifecycle in SQLite without opening Issues.

`ripplefix verify --json` reports `observationHealth`, `consecutiveFailures` and
`lastSuccessfulScanAt` per migration, and the text output shows observation
health when it is not `fresh`. The metrics expose the same split:
`ripplefix_verification_observation_health{repo,state="fresh|stale|unreachable"}`
and `ripplefix_verification_last_success_timestamp_seconds{repo}`.

## Security

- GitHub webhooks are **HMAC-SHA256 verified** (constant-time) — fail-closed in production (`GITHUB_WEBHOOK_SECRET`).
- GitHub App permissions are least-privilege: `contents: read`, `pull_requests: write` and `issues: write`. The tracking Issue lifecycle is best-effort: without `issues: write` verification still records every state in SQLite, and the missing permission is logged as a warning naming `issues: write`.
- **Supply chain** — published releases are built in GitHub Actions and published with provenance: v1.5.0 (and v1.4.0) carry **npm publish attestations** and **SLSA provenance v1** on the registry. Container images are built for `linux/amd64` and `linux/arm64` and published to GHCR under **one multi-arch manifest digest**, so the version tags (`1.5.0`, `1.5`, `latest`, `sha-…`) all resolve to the same image.
- **No consumer source code is stored** — clones are ephemeral temp dirs, cleaned up after each run.
- **Nothing hangs forever** — every consumer operation runs under a timeout, and a timeout fails that consumer loudly instead of stalling the run.
- **Nothing floods a consumer** — the pull requests one repository may receive, and the approval actions one approver may make, are capped.
- Scans/products never auto-merge; every PR is reviewable and reversible.

## Development

```bash
npm install
npm run dev          # ts-node
npm run type-check   # tsc --noEmit
npm run lint:ci      # zero-warning gate
npm test             # jest (unit + skipped integration/e2e)
npm run build        # tsc → dist/
```

## Docs

- [User documentation](docs/index.md)
- [Architecture](docs/architecture.md)
- [Resume map](docs/resume-map.md) — what runs, what is built but idle, and the order to rejoin them
- [Fixture organization](docs/fixture-org.md) — the `ripplefix-labs` live fixture org for `discover` and the verification loop, and how to reset it

## Roadmap

**v1 — shipped.** GitHub · TS + Python consumers · 9 CLI commands · REST **and** GraphQL · verified webhooks · SQLite state · validation sandbox · test-fixture remediation · autonomy dial · LLM cost caps · Docker.

**v1.2 — shipped.** `ripplefix rollback` undoes the migration PRs Ripplefix opened, from the
CLI · the safety layer wired into the pipeline (permissions, idempotency, dry-run) ·
GitHub Enterprise, GitLab and Bitbucket Cloud behind one `PlatformClient` seam.

**v1.5 — the wiring pass (done).** `WorkflowEngine` + `PolicyEngine` + `ApprovalManager` are now the spine of the orchestrator: every run is a real workflow, and the per-change autonomy decision is enforced rather than merely logged. Since then: the LLM fixer receives the target API's schema, the two metrics registries were merged into one, and the dead modules were deleted. Remaining: the idle cost-control duplicate, the per-operation timeouts and rate limits.
See [docs/resume-map.md](docs/resume-map.md).

**v1.4 — config schema + watcher.** `ripplefix.yaml` is now defined by a Zod schema (`src/config/schema.ts`). `ripplefix validate` reports structured errors with field paths and a `--json` mode. `ripplefix server --watch` polls the config and reloads without restarting; invalid edits keep the previous good config, so an in-progress save never crashes a long-running daemon.

**v1.5 — visible and verified.** The migration graph, risk score and staged
migration-tax funnel turn a run into a blast-radius report; the closed-loop
verification re-scans the merged commit and HEAD to prove each migration
actually landed. Positioning: *see your API's blast radius before you ship* →
*verified API migrations*.

**v1.6 — consumer onboarding.** `ripplefix discover --org` lists an
organization's repositories through the REST repositories API, scans
candidates with the existing call-site scanner (in the language a root
manifest names, with a regex fallback reported as `language: unknown` and
low confidence when no manifest is recognized), reports skipped and
unverifiable repositories explicitly, and offers to add discovered consumers
to `ripplefix.yaml` (`--write`).

**v2 — reach.** Real OpenTelemetry SDK. Azure DevOps now joins the `PlatformClient` seam, so GitHub, GitHub Enterprise, GitLab, Bitbucket Cloud and Azure DevOps all run the same pipeline.

**Never.** Auto-merge. Ripplefix opens reviewable PRs; merging stays a human decision, by design.

## License

MIT — see [LICENSE](LICENSE). Ripplefix is an open-source project; PRs welcome.
