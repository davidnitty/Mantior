# Ripplefix Architecture

## High-Level Overview

```
┌───────────────────────────────────────────────────────────────────────────┐
│ Ripplefix                                                                   │
│                                                                           │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐                        │
│  │     CLI     │  │   Server    │  │   Webhook   │                        │
│  │  Commands   │  │    Daemon   │  │   Handler   │                        │
│  └─────────────┘  └─────────────┘  └─────────────┘                        │
│         │                │                │                               │
│         └────────────────┼────────────────┘                               │
│                          ▼                                                │
│              ┌─────────────────────┐                                      │
│              │    Orchestrator     │                                      │
│              │      (Core)         │                                      │
│              └─────────────────────┘                                      │
│        ┌──────────────┼─────────────────┐                                 │
│        ▼              ▼                 ▼                                 │
│  ┌─────────────┐ ┌─────────────┐ ┌─────────────┐                          │
│  │    Diff     │ │   Scanner   │ │   Fixer     │                          │
│  │   Engine    │ │   (AST)     │ │   Engine    │                          │
│  └─────────────┘ └─────────────┘ └─────────────┘                          │
│        │              │                 │                                 │
│        └──────────────┼─────────────────┘                                 │
│                       ▼                                                   │
│              ┌─────────────────────┐                                      │
│              │     GitHub API      │                                      │
│              │     (PR Opener)     │                                      │
│              └─────────────────────┘                                      │
│                       │                                                    │
│                       ▼                                                    │
│              ┌─────────────────────┐                                      │
│              │       SQLite        │                                      │
│              │     Database        │                                      │
│              └─────────────────────┘                                      │
└───────────────────────────────────────────────────────────────────────────┘
```

## Component Details

### Orchestrator (`src/orchestrator.ts`)

Every run is a `WorkflowEngine` workflow with six ordered steps:

```
diff ──▶ gate ──▶ scan ──▶ fix ──▶ validate ──▶ pr
```

The orchestrator builds the steps, awaits the workflow, and derives its run summary
from the result. It coordinates the whole pipeline: diff the specs, judge every change
against policy and autonomy, clone each consumer, locate call sites, apply the fixes that
were *allowed*, run the consumer's own validation pipeline in the sandbox, open
deduplicated PRs, and record every run to SQLite.

### Policy Gate (`src/policy/gate.ts`)

The decision layer. For every breaking change it combines three independent sources of
truth — the `PolicyEngine` rules, the `AutonomyManager` dial (including per-change-type
overrides and per-level confidence thresholds) and the `ApprovalManager` sign-off gates —
into one enforceable verdict: may the fixer touch consumer code, may a PR be opened, and
does a human have to look at it.

Hard refusals win over everything: a change type that can never be automated, or one a
policy rule denies, is never modified. Nothing is dropped silently — anything the gate
holds back is listed in the PR body and recorded in the `autonomy_logs` audit trail.

### Diff Engine (`src/diff/engine.ts`)
Parses OpenAPI specs (JSON or YAML, URL or local path) and compares the live
spec against the pinned spec. Classifies changes by type and severity
(`breaking` / `risky` / `safe`) with confidence scores.

### Scanner / AST Walker (`src/scanner/`)
- `ast-walker.ts` — ts-morph walker for TypeScript/JavaScript: property access,
  destructuring, spread, import/type references.
- `ast-walker-python.ts` — CPython `ast` module via a child process (portable,
  no shell); Python 3 required.
- Other languages fall back to deterministic line-aware regex matching.
- `repo-cloner.ts` — shallow-clones consumer repos to temp dirs; cleans up after.

### Fixer Engine (`src/fixer/`)
- `deterministic.ts` — deterministic rule engine first (mapping-driven renames),
  complexity scoring (`low` / `medium` / `high` / `ambiguous`).
- `llm-fallback.ts` — OpenAI fallback for medium/high complexity, confidence
  gate ≥ 70%, cached responses.

### Workflow Engine (`src/orchestration/workflow.ts`)

Runs the pipeline's steps with retries, timeouts, dependency ordering, approval gates
and rollback-on-failure. `runWorkflow()` awaits completion (the orchestrator's path);
`startWorkflow()` is the fire-and-forget variant for event-driven callers. Finished
workflows stay in memory so the dashboard can list them, capped at the most recent 100.

### Platform Layer (`src/platforms/`)
The seam every code-hosting platform implements:
- `platform.ts` — the `PlatformClient` contract (open, inspect, list, close, label,
  review, branch and CI operations) and `RepoRef` (host, owner, repository).
- `detect.ts` — turns a consumer's repository URL into a platform and repository
  (HTTPS, SSH and plain `owner/repo`); GitHub Enterprise, self-hosted GitLab and
  Azure DevOps Server are recognised from their configured base URL.
- `registry.ts` — resolves the token of a platform (config first, environment second)
  and hands out the client.
- `github-client.ts` — GitHub and GitHub Enterprise; the API base URL is the only
  difference between them.
- `gitlab-client.ts` — GitLab REST v4 merge requests, project forks included.
- `bitbucket-client.ts` — Bitbucket Cloud pull requests (username + app password).
- `azure-devops-client.ts` — Azure DevOps pull requests (personal access token); the
  organization and the project come from the repository URL.
- `http.ts` — the shared HTTP client: transient failures (429, 5xx, network) are
  retried, a 4xx never is.

### Pull Requests (`src/github/`)
- `pr-opener.ts` — the git work (branch, files, commit, push) plus the platform calls.
- `pr-dedupe.ts` — never opens duplicate PRs; closes stale ones.
- `pr-reverter.ts` — the rollback: closes an open migration, opens a compensating
  pull request for a merged one.

### Database (`src/state/database.ts`)
SQLite at `~/.ripplefix/ripplefix.db`. Tables: `scans`, `prs`, `errors`, `metrics`,
`configs`, `consumers`. Powers `status` and `logs`.

### Webhook (`src/webhook/`)
HMAC-SHA256 (constant-time) signature verification (fail-closed in production),
event routing (ping/push/pull_request/check_suite), rate limiting, and a
`setupGitHubWebhook` helper to register the hook.

### Quality (Phase 1 posture)
Jest (80% global / 90% diff / 85% fixer+scanner coverage), ESLint
(type-checked, zero-warning CI gate), Prettier, husky pre-commit/pre-push,
GitHub Actions CI.
