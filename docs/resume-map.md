# Mantior — Resume Map

**Written:** 2026-12-04 · **Updated:** 2026-12-10 · **Covers:** the wiring pass (21 upstream commits + this work)

This document exists because the codebase had **two layers that were never joined**. Reading
the source top-to-bottom felt confusing precisely because a large amount of finished,
unit-tested code was never invoked at runtime. This map says what runs now, what is still
idle, and what to do next.

---

## 1. Where the project stands now

| | |
| :--- | :--- |
| Type-check | clean — `tsc --noEmit`, exit 0 |
| Lint | clean — `eslint --max-warnings=0`, exit 0 |
| Tests | 385 passing / 387 (56 suites passed, 2 skipped) |
| Coverage | 82.25% statements · 65.19% branches · 84.87% functions |
| Workflow coverage | `src/orchestrator.ts` 66.9% (was 11.9%) |

**Mantior v1 shipped. The wiring pass is now done**: the `WorkflowEngine`,
`PolicyEngine` and `ApprovalManager` that used to sit idle are the spine of the
pipeline, and the per-change autonomy decision is *enforced* instead of merely logged.

---

## 2. What the wiring pass changed

### Before

`Orchestrator.run()` was one long procedural method. It computed a per-change autonomy
decision via `getActionPermissions()`, wrote it to the `autonomy_logs` audit trail —
**and then ignored it**. A change that policy said must never be automated was fixed
anyway. The `WorkflowEngine`, `PolicyEngine`, `ApprovalManager`, `DryRunManager`,
`IdempotencyManager`, `PermissionManager`, connectors, knowledge layer and tools were
all unit-tested but had **zero runtime call sites**.

The dashboard made this visible: `GET /api/workflows` returned `[]` forever, because
`workflowEngine.startWorkflow()` was never called. `/api/workflows/:id/approve`
approved a workflow that did not exist.

### After

Every run is a real workflow:

```
diff ──▶ gate ──▶ scan ──▶ fix ──▶ validate ──▶ pr
```

| Change | Detail |
| :--- | :--- |
| `WorkflowEngine.runWorkflow()` | new awaitable entry point; `startWorkflow()` stays for event-driven callers. Finished workflows are capped at 100 so the daemon cannot leak. |
| `src/policy/gate.ts` | **new.** The decision layer: one verdict per breaking change, combining policy rules, the autonomy dial and the approval gates. |
| `Orchestrator.run()` | now builds the six steps and awaits the workflow; the result summary is derived from the workflow, and the run id is returned. |
| Per-change enforcement | `applyFix` and `openPR` are now honoured. A change the gate refuses is **not** modified in the consumer. |
| Approval queue | the shared `approvalManager` is used, so approvals raised by a run appear on the dashboard. |
| `/api/approvals`, `/api/autonomy` | new endpoints: the pending approval queue and the enforced decisions. |
| PR body | now lists the changes the gate held back, and the real autonomy level. |
| CLI | `fix` prints how many changes need a human and the workflow id. |

### One bug fixed along the way

`configHash()` called `readFileSync()` unguarded, so a scan that failed *because the
config file was missing* could never be recorded — `recordFailedScan()` threw and the
error was swallowed. It now falls back to a stable hash of the path.

---

## 3. How the decision layer works

```ts
for each breaking change:
  confidence = ConfidenceCalculator.calculate(change)
  permissions = AutonomyManager.getActionPermissions(change, confidence)  // level + overrides
  policy     = PolicyEngine.evaluate(context)                            // priority rules
  approval   = ApprovalManager.requiresApproval(context)                 // human sign-off
```

The merge order matters, and **hard refusals win over everything**:

1. `permissions.allowed === false` → `manual_required`. The change type can never be
   automated (`neverAutomate`).
2. `policy.allowed === false` → `manual_required`. A policy rule denied it.
3. Otherwise the per-change effective level decides:
   `monitor` / `recommend` → not fixed · `simulate` → fixed locally, no PR ·
   `pr_with_approval` / `auto_execute` → fixed and PR'd.

`requiresReview` is the union of the autonomy permission and the policy verdict, and
drives the PR body's "Changes Requiring Manual Review" section.

### Severity mapping

The diff engine's severity scale (`breaking` / `risky` / `safe`) is not the policy
scale (`critical` / `high` / `medium` / `low`), so `toPolicySeverity()` maps
between them. **Removals are critical** (endpoint, schema, type or field) because they
break every consumer at once; other breaking changes are high.

### Nothing is dropped silently

A change downgraded for low confidence at level 4 becomes `simulate` — it is not PR'd.
It is not silently discarded either: it is listed in the PR body under
"Changes Requiring Manual Review", counted in `changesRequiringReview`, and recorded in
the `autonomy_logs` audit trail.

When a PR is opened, the fixer receives **only the changes the PR actually carries**, so
what a reviewer approves is exactly what they get. In simulate / dry-run mode every
fixable change is applied to the clone instead.

---

## 4. The pipeline steps

| Step | Does | Rollback |
| :--- | :--- | :--- |
| `diff` | compares live spec vs. new spec (REST or GraphQL SDL) | — |
| `gate` | one enforced decision per change | — |
| `scan` | clones each consumer, locates call sites | discards clones |
| `fix` | applies gated fixes, remediates test fixtures | discards clones |
| `validate` | runs the consumer's pipeline in the Warden sandbox | — |
| `pr` | deduplicated PR opening | — |

Consumer clones are ephemeral and are removed in a `finally` block — no source code is
ever persisted.

---

## 5. Still built but idle

These remain unwired. They are real, tested code, but nothing calls them.

| Module | Why it is still idle |
| :--- | :--- |
| `src/safety/audit.ts` | safety-specific audit entries; the safety modules write to the plain audit trail instead |
| `src/knowledge/runbooks.ts` | incident procedures; automated steps are placeholders |
| `src/validation/report.ts` | report rendering; nothing consumes it yet |
| `src/monitoring/metrics.ts` | 8 metrics on the shared registry; only `activeWorkflows` and `workflowDuration` have producers |

---

## 6. The safety layer is wired

The connectors and the first four safety modules are no longer idle — they run inside
the pipeline:

| Module | Where it runs now |
| :--- | :--- |
| `src/connectors/rest.ts` | every outbound spec fetch (diff engine, spec registry, GraphQL SDL): transient failures are retried and every attempt lands in the audit trail |
| `src/safety/permissions.ts` | the decision layer caps a **production** run at "PR with human approval" — the agent identity holds no production grant |
| `src/safety/idempotency.ts` | the per-consumer loop: the same consumer, branch, target API and change set is fixed once, and a replay reuses the cached fix |
| `src/safety/dry-run.ts` | `--dry-run` is a real simulation: the fix is produced, the before/after state is captured, the consumer's own pipeline runs against it, and the run reports what would have changed |
| `src/safety/rollback.ts` | `mantior rollback`: the compensation plans that undo the migration PRs Mantior opened — and the undo hook that unwinds a partially applied rollback |
| `src/safety/timeouts.ts` | every consumer operation — the clone, the call-site scan, the fix, the validation and the pull request — runs under a timeout; a timeout fails the consumer and is audited |
| `src/safety/rate-limit.ts` | the pull requests one repository may receive, and the approval actions one approver may make |

Two bugs fell out of the wiring:

- The patched files are written into the clone **before** validation, so the validation
  sandbox finally runs against the fixed code instead of the original.
- `--dry-run` validates too. The point of a simulation is to answer "would the
  consumer's own tests pass with this fix?".

---

## 7. The duplication that is still there

| Concern | Running | Idle duplicate | Verdict |
| :--- | :--- | :--- | :--- |
| Cost control | `src/cost-control.ts` (SQLite-backed, **used**) | — | resolved: the idle twin was deleted |
| Metrics | `src/metrics.ts` — **one registry** behind `/metrics` and `/api/metrics` | — | resolved: merged into a single registry |
| Diff | `src/diff/engine.ts` (**used**) | `src/knowledge/specs.ts` `compareSpecs` (endpoints only) | keep the engine |
| Tests | `src/validation/runner.ts` (sandboxed, **used**) | — | resolved: the unsandboxed twin was deleted |
| Policy | `src/policy/gate.ts` + `engine.ts` + `autonomy/levels.ts` (**used**) | — | resolved by the wiring pass |

### The metrics split-brain is fixed

Both registries defined a metric **named** `mantior_errors_total` with **different label
sets** — `{module}` in one, `{module,type}` in the other — which Prometheus rejects as an
inconsistent scrape, and which prom-client refuses to register twice. There is now **one**
registry (`src/metrics.ts`): the monitoring copy of the counter had no call sites and was
deleted, the live series `mantior_errors_total{module="..."}` is unchanged, and `/metrics`
and `/api/metrics` serve the same exposition.

---

## 8. The biggest remaining opportunity

**The LLM fixer now gets schema context.** `buildPrompt()` in
`src/fixer/llm-fallback.ts` used to send the call site and the change message and
nothing else, so the model was asked to fix a contract it could not see.
`src/knowledge/schema-context.ts` now renders the target API's endpoints and schemas for
the change being fixed, and the prompt cache is keyed by the change *and* the schema, so
a fix for one rename can never be replayed for another.

What is left: the LLM path is still only a fallback for medium/high-complexity changes,
and the deterministic fixer does not consume the same context.

---

## 9. The platform layer is real

The code used to speak Octokit everywhere: `pr-opener.ts`, `pr-dedupe.ts` and
`pr-reverter.ts` each called the GitHub API themselves, and the config knew one
token. There is now a seam:

| Module | What it does |
| :--- | :--- |
| `src/platforms/platform.ts` | the `PlatformClient` contract every platform implements, plus `RepoRef` |
| `src/platforms/detect.ts` | a consumer's repository URL → platform + repository (HTTPS, SSH, plain `owner/repo`) |
| `src/platforms/registry.ts` | the token of a platform (config first, environment second) and the client |
| `src/platforms/github-client.ts` | GitHub and GitHub Enterprise - one implementation, the API base URL is the only difference |
| `src/platforms/gitlab-client.ts` | GitLab REST v4 merge requests, project forks included |
| `src/platforms/bitbucket-client.ts` | Bitbucket Cloud pull requests - username + app password |
| `src/platforms/http.ts` | the shared HTTP client: retries 429/5xx/network, never a 4xx |

The git work (branch, files, commit, push) stayed where it was - it is the same
on every platform. What moved behind the seam: forks, tokens, pull request vs.
merge request, labels, reviewers, branch management and the CI wait.

Three consequences worth knowing:

- `mantior rollback` now works on GitLab too, because the reverter asks the
  platform what state a pull request is in instead of assuming GitHub.
- The `prs` table records the platform of every pull request, so a rollback can
  find the right client later.
- `pr-monitor.ts` was deleted: the CI wait belongs to the platform client, and
  nothing called it.

Bitbucket Cloud came last, because its authentication is the odd one out: an app
password only works together with a username, so the config grew a
`bitbucket_username`. Two of its limits are reported honestly instead of being
hidden: Bitbucket pull requests have no labels, and a declined pull request
cannot be reopened through the API - so a rollback that has to undo a closed
Bitbucket pull request says so.

Bitbucket Server / Data Center is not covered: it is a different API surface with
different authentication.

---

## 10. Reading order

1. `src/orchestrator.ts` — the workflow you now have (read this first)
2. `src/policy/gate.ts` — the decision layer
3. `src/policy/engine.ts` — the rules behind it
4. `src/autonomy/levels.ts` — the dial
5. `src/orchestration/workflow.ts` — the engine that runs the steps
6. `src/platforms/platform.ts` — the seam every code-hosting platform implements
7. `src/dashboard/api.ts` — the API surface over all of it

Section 5 is the table of contents for the idle layer. (The `src/core/index.ts`
barrel that used to list it was deleted — nothing imported it.)
