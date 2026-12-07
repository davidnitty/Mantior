# Mantior Architecture

## High-Level Overview

```
┌───────────────────────────────────────────────────────────────────────────┐
│ Mantior                                                                   │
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

### PR Opener (`src/github/`)
- `pr-opener.ts` — direct-branch strategy with automatic fork fallback.
- `pr-dedupe.ts` — never opens duplicate PRs; closes stale ones.
- `pr-monitor.ts` — waits for CI checks.
- GitLab (v2) and Bitbucket (v3) clients land in `src/platforms/`; the platform
  seam is introduced together with the first real implementation.

### Database (`src/state/database.ts`)
SQLite at `~/.mantior/mantior.db`. Tables: `scans`, `prs`, `errors`, `metrics`,
`configs`, `consumers`. Powers `status` and `logs`.

### Webhook (`src/webhook/`)
HMAC-SHA256 (constant-time) signature verification (fail-closed in production),
event routing (ping/push/pull_request/check_suite), rate limiting, and a
`setupGitHubWebhook` helper to register the hook.

### Quality (Phase 1 posture)
Jest (80% global / 90% diff / 85% fixer+scanner coverage), ESLint
(type-checked, zero-warning CI gate), Prettier, husky pre-commit/pre-push,
GitHub Actions CI.
