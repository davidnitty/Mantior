# Fixture organization: `ripplefix-labs`

`ripplefix-labs` is the standing live fixture organization for Ripplefix. It exercises
`ripplefix discover --org` and the verification loop (fix -> PR -> tracking Issue ->
merge -> merge-SHA re-scan -> regression -> access loss) against real GitHub
repositories instead of mocks. The fixtures are deliberately small and private.

> On 2026-12-26 the fixture organization was renamed from `mantior-labs` to
> `ripplefix-labs` and the GitHub App from `mantior-verify` to `ripplefix-verify`.
> Earlier rehearsal records below use the new names. The reset script accepts the
> legacy `mantior-labs` organization name and `MANTIOR_FIXTURE_ORG` with a warning.

## Repositories

| Repository | Seed state | What it exercises |
| :--- | :--- | :--- |
| `ripplefix-labs/web-checkout` | Private, default branch `main`; `README.md`, `package.json`, `tsconfig.json`, `src/client.ts`, `src/users.ts` | `ripplefix discover --org ripplefix-labs` scans it as TypeScript AST (`package.json` + `tsconfig.json`) and finds two `email` call sites (`src/client.ts:11` property access and `src/users.ts:4` destructured binding). The rename diff `email` -> `emailAddress` with a `User.email` -> `User.emailAddress` mapping gives the deterministic fixer a full fix. |
| `ripplefix-labs/static-site` | Private, default branch `main`; `README.md`, `public/app.mjs`, `public/client.js` (no root manifest) | A manifest-less repository that contains code: `ripplefix discover --org ripplefix-labs` scans it with the regex fallback and reports `language: unknown`, `scanner: regex`, `confidence: low`, `status: call_sites` with three `email` matches (`public/app.mjs:2`, `public/app.mjs:3`, `public/client.js:2`). Its low-confidence call sites are still offered in `consumersToAdd` with `language: unknown`, and `ripplefix fix` scans it with the regex fallback. |
| `ripplefix-labs/docs-portal` | Private, default branch `main`; `README.md` only | A manifest-less documentation-only repository: `ripplefix discover` scans it with the regex fallback and reports `language: unknown`, `confidence: low`, `status: clean` (README only, so no matches). |

### Seed details

- `README.md` in each repository says what the repository is for and points back to this
  document; the reset script restores it along with the code files.
- `src/client.ts`: `User` interface (`id`, `email`, `name`) and `response.data.email` at line 11.
- `src/users.ts`: bare shorthand destructuring `const { email } = response;` at line 4
  and `return email;` at line 5. The deterministic fixer rewrites the shorthand
  binding and its references together (`const { emailAddress } = response;` and
  `return emailAddress;`).
- `public/app.mjs`: bare shorthand destructuring `const { email } = response;` at line 2
  and `return email;` at line 3.
- `public/client.js`: `response.data.email` at line 2.
- `static-site` has no `package.json` or `tsconfig.json`: language detection falls back
  to `unknown` and both `discover` and `fix` scan it with the regex scanner instead of
  the TypeScript AST. Do not add a manifest; the repository exists to exercise the
  fallback path live.
- `data/seed.txt` is a temporary ~31 KB file from the v1.6.1 `size: 0` investigation;
  the reset script removes it. It is not a scan target.

## Reset

Restore all three repositories to the seed state with:

```bash
GITHUB_TOKEN=<token with repo write access> node scripts/reset-fixture-org.mjs --dry-run
GITHUB_TOKEN=<token with repo write access> node scripts/reset-fixture-org.mjs
```

The script restores every seed file (all five `web-checkout` files, the
`docs-portal` README, and the `static-site` README plus its two `public/` files) on
`main` through the GitHub Contents API, removes
`web-checkout/data/seed.txt`, closes open `[Ripplefix]` tracking Issues, closes
open Ripplefix migration PRs, and deletes leftover `ripplefix/auto-fix-*` branches.
Merged PRs and closed Issues remain as history. It needs only Node >= 18 and a
classic `repo`-scoped token (or an equivalent fine-grained token with contents and
issues write access to all three repositories). `RIPPLEFIX_FIXTURE_ORG` overrides the
organization name (any organization other than `ripplefix-labs` also needs `--force`);
never commit the token. A `PUT`/`DELETE` whose response is lost to a network timeout
is re-checked against the file contents, so a retry does not abort on its own first
write.

## Rehearsing `ripplefix discover --org`

Create a local OpenAPI pair where `User.email` is removed (or renamed) and a
`ripplefix.yaml` with `consumers: []` and those two specs, then run:

```bash
ripplefix discover --org ripplefix-labs --json -c ripplefix.yaml
```

Expected clean report after a reset:

- `summary`: `listed 3`, `scanned 3`, `withCallSites 2`, `clean 1`, `unverifiable 0`, `skipped 0`, `callSites 5`, `astCallSites 2`, `regexMatches 3`.
- `web-checkout`: `status: call_sites`, manifest `package.json`, language `typescript`, scanner `ast`, confidence `high`, sites `src/client.ts:11` and `src/users.ts:4` (target `email`).
- `static-site`: no manifest, `status: call_sites`, language `unknown`, scanner `regex`, confidence `low`, sites `public/app.mjs:2`, `public/app.mjs:3`, and `public/client.js:2` (target `email`).
- `docs-portal`: no manifest, `status: clean`, language `unknown`, scanner `regex`, confidence `low`, 0 call sites. The clean result is low-confidence evidence (README only; the fallback found nothing), not proof that the repository does not use the API.
- `consumersToAdd`: `[{ repo: https://github.com/ripplefix-labs/static-site.git, branch: main, language: unknown, platform: github }, { repo: https://github.com/ripplefix-labs/web-checkout.git, branch: main, language: typescript, platform: github }]`.
- `write: null`.

The text report adds `Low confidence: 2 without a recognized root manifest (language: unknown, regex fallback) - review before trusting clean results`, labels the `static-site` call sites `regex fallback (low confidence) - review`, and annotates `docs-portal` as `(low confidence)` under `Scanned with no matching call sites`. Running the same command with `--write` adds both consumers to `ripplefix.yaml`; the `static-site` entry is written with `language: unknown`, `platform: github`, and `branch: main`. Re-running `discover` after that shows its call sites as `already in ripplefix.yaml`.

Give the GitHub API a few retries: the network path to `api.github.com` and
`github.com` can time out; a failed clone must show up as `unverifiable`, never as
`clean`. If the `docs-portal` clone itself times out, that run reports `docs-portal` as
`unverifiable` (`clone failed`) even though the expected result is a low-confidence
`clean` — observed live on 2026-12-20 and again on 2026-12-21, with the other
repositories still scanned normally in the same run. A `static-site` clone timeout is
reported the same way. Freshly
created fixture repositories can report `size: 0` even with files (observed on all
three when newly created; `docs-portal` still reports `size: 0` with its README); `discover`
clones `size: 0` repositories without `--branch` and classifies them from the checkout.

## Rehearsing the verification loop

1. Use a rename diff (`email` -> `emailAddress` in `User`) and a `ripplefix.yaml` with:
   `api.spec` / `api.reference_url` pointing at the specs, `consumers` containing
   `https://github.com/ripplefix-labs/web-checkout.git` (`main`, `typescript`, `github`),
   `mappings: [{ old_path: User.email, new_path: User.emailAddress }]`, `rules.auto_pr: true`,
   and `validation.enabled: false` for a fast rehearsal.
2. Run `ripplefix fix -c ripplefix.yaml --json` with `GITHUB_TOKEN` set and a disposable
   home (`USERPROFILE` / `HOME` pointing at a temp directory, so `~/.ripplefix/ripplefix.db`
   is isolated; set `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and
   `GIT_COMMITTER_EMAIL` for the PR commit).
   It opens a migration PR (`prsOpened: 1`) and a `[Ripplefix]` tracking Issue; if the
   Issue is missing, check the run log for the best-effort Issue warning (usually an
   `issues: write` permission gap).
3. Squash-merge the PR (`merge_method: squash`), then verify the same disposable home:
   `ripplefix verify --repo ripplefix-labs/web-checkout --pr <number> --sha <merge_commit_sha> --json -c ripplefix.yaml`.
   Expected: `state: verified`, both call sites verified, `observationHealth: fresh`,
   the tracking Issue closes with the `Verified at <sha>` comment, and `ripplefix status --json`
   reports the migration under `migrationFunnel` as `verified`.
4. Restore the seed files on `main` and run
   `ripplefix verify --repo ripplefix-labs/web-checkout --json -c ripplefix.yaml`.
   Expected: `state: regression`, both sites `regression`, the Issue reopens with the
   `Regression at <sha>` comment. The reset script can do the restore here: the
   tracking Issue is closed after step 3, so the script leaves it alone and only
   removes leftover branches. Run the reset script while the Issue is still open and
   it closes the Issue first; the regression check then reopens it.
5. Simulate revoked access with an invalid token (`GITHUB_TOKEN=invalid` for the verify
   call; do not revoke or overwrite the real credential). Expected: `state: unverifiable`,
   `verified: 0`, `observationHealth: unreachable`, the Issue stays open, and the
   migration is never advertised as verified.
6. Run the reset script again to leave the fixtures in their seed state.

## Rehearsing the regex fallback consumer

`static-site` exercises the full verification loop through the regex fallback:

1. Use a rename diff (`email` -> `emailAddress` in `User`) with
   `mappings: [{ old_path: User.email, new_path: User.emailAddress }]` and a
   `ripplefix.yaml` whose single consumer is `https://github.com/ripplefix-labs/static-site.git`
   (`main`, `unknown`, `github`), with `rules.auto_pr: true` and
   `validation.enabled: false`.
2. Run `ripplefix fix --json -c ripplefix.yaml` with `GITHUB_TOKEN` set and a
   disposable home (`USERPROFILE` / `HOME`; set `GIT_AUTHOR_NAME`,
   `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` for the PR
   commit). A first attempt can fail with a transient clone timeout
   (`errorsCount: 1`, `prsOpened: 0`, no PR); retry. Expected on success:
   `status: success`, `changesDetected: 1`, `consumersScanned: 1`, `prsOpened: 1`,
   `manualInterventions: 1`, `errorsCount: 0`. `fix` opens a migration PR (PR #1 in
   the 2026-12-26 run) and a tracking Issue (#2) with two proposed call sites
   (`public/client.js:2`, `public/app.mjs:2`). The PR rewrites both files fully
   (`public/app.mjs`: `const { emailAddress } = response; return emailAddress;`;
   `public/client.js`: `response.data.emailAddress`); the third call site
   (`public/app.mjs:3`) is the overlapping-rename site counted under
   `manualInterventions` and is not a proposed site on the Issue. The PR body
   reports `2` automated fixes, `1 change(s) still need a human`, risk `30/100 —
   medium`, and a migration graph whose call-site labels show the temp clone path
   (`...\Temp\ripplefix-consumer-...`).
3. Squash-merge the PR (`merge_method: squash`) and run
   `ripplefix verify --repo ripplefix-labs/static-site --pr <number> --sha <merge_commit_sha> --json -c ripplefix.yaml`
   with the same disposable home. Expected: `state: verified`, `verified: 2`,
   `unverifiable: 0`, `observationHealth: fresh`, `consecutiveFailures: 0`; the
   tracking Issue closes (`state_reason: completed`) with the `Verified at <sha>.`
   comment; `ripplefix status --json` (it takes no `-c` option and reads the default
   DB in the disposable home) lists the migration under `migrationFunnel` as
   `verified` (`count: 1`, `hours: 4`, `cost: 400`, `USD`).
4. Run the reset script to restore the seed files on `main` (the Issue is closed,
   so it is left alone; leftover `ripplefix/auto-fix-*` branches are deleted), then
   run `ripplefix verify --repo ripplefix-labs/static-site --json -c ripplefix.yaml`.
   Expected: the repository wrapper reports `state: regression`, `regression: 2`,
   both sites `reappeared at HEAD`, `observationHealth: fresh`; the Issue reopens
   (`state_reason: reopened`) with the `Regression at <sha>.` comment listing
   `public/app.mjs:2` and `public/client.js:2`. Repeated HEAD runs do not add
   duplicate comments.
5. Simulate revoked access with an invalid token (`GITHUB_TOKEN=invalid` for the
   verify call; do not revoke or overwrite the real credential). Expected:
   `state: unverifiable`, `verified: 0`, `unverifiable: 2`, `observationHealth:
   unreachable`, `consecutiveFailures: 1`, `lastSuccessfulScanAt` unchanged, and
   the Issue stays open with no new comment; the migration is never advertised as
   verified.
6. Run the reset script again to leave the fixtures in their seed state (it closes
   the reopened Issue with `Closed as part of the ripplefix-labs fixture reset.`).

## Known limits of the fixtures

- A genuinely empty repository is not part of the fixture org; the `empty` path is
  covered by `organization-discovery.test.ts` and a local bare-repo check.
- `docs-portal` has no code at all; it exercises a low-confidence `clean` result.
  `static-site` exercises low-confidence regex matches (`call_sites` with three
  matches), writing a `language: unknown` consumer, and the full regex-fallback
  fix -> PR -> verify loop (PR #1, Issue #2, `verified` -> `regression` ->
  `unverifiable`). A diff whose only searchable change is `schema_renamed` is
  reported `unverifiable` for regex-scanned and Python repositories (the regex and
  Python scanners search only `property_removed` and `property_renamed` by property
  name).
- The deterministic fixer is a property-token rename, not a scope-aware refactor: it
  rewrites matching tokens across the file. An explicit destructuring alias
  (`const { email: mail } = response;`) keeps its local name and only the property
  key is renamed (`const { emailAddress: mail } = response;`). When one file contains
  two call sites for the same rename, the first site's file-wide rewrite also renames
  the second; the second site is then counted under `manualInterventions` even though
  the file is fully rewritten (observed on `static-site` `public/app.mjs` lines 2-3).
- Observed on `static-site`: the PR body's migration-graph call-site labels show the
  absolute temp clone path (`C:\Users\...\Temp\ripplefix-consumer-...`) instead of
  repository-relative paths, and the tracking Issue proposes only the two call sites
  the deterministic fixer handled (`public/client.js:2`, `public/app.mjs:2`), not the
  overlapping site at `public/app.mjs:3` that is counted under
  `manualInterventions`.

## Live rehearsal record

On 2026-12-20 (v1.6.1), a full live rehearsal against these fixtures produced PR #1
and tracking Issue #2 on `ripplefix-labs/web-checkout`: `fix` opened both, squash merge
`5e47e2769e27d45afc457c3ccdd39aad5a62a036` re-scanned to `verified` and closed the
Issue, reverting the files produced `regression` and reopened the Issue, and a verify
call with an invalid token produced `unverifiable` (never `verified`). Two transient
clone timeouts during the merge verification kept `merged_unverified` and degraded
observation health `fresh` -> `stale` before the successful scan restored `fresh`.
The rehearsal ran with the operator's `repo`-scoped user token (local credential
manager), not the `ripplefix-verify` GitHub App installation token, so Issue #2 was
updated as `davidnitty`; the App's `issues: write` path was confirmed separately on
2026-12-19 (tracking Issue #32). Webhook delivery (`pull_request` closed and merged)
was not exercised because there is no public endpoint; the manual
`ripplefix verify --pr <n> --sha <sha>` and HEAD `verify` paths of the same service
were used.

On 2026-12-21 (v1.6.2), the manifest-less fallback path was exercised live against
`ripplefix-labs/static-site` (a private repository with no root manifest): the reset
script restored its seed files, and `ripplefix discover --org ripplefix-labs --json`
reported `listed 3`, `scanned 3`, `withCallSites 2`, `clean 1`, `unverifiable 0`,
`skipped 0`, `callSites 5`, `astCallSites 2`, `regexMatches 3`. A first attempt hit a
`docs-portal` clone timeout and honestly reported `docs-portal` as `unverifiable`;
the next attempt was clean. `discover --write --json` persisted `static-site` in
`ripplefix.yaml` with `language: unknown`, and `ripplefix fix --dry-run --json` on that
consumer reported `manualInterventions: 1` as described above.

On 2026-12-26 (v1.6.2 build, isolated DB), the full fix -> PR -> verify loop ran live
against `ripplefix-labs/static-site` (`language: unknown`). The first `ripplefix fix`
attempt failed with a transient `github.com:443` clone timeout (`errorsCount: 1`,
`prsOpened: 0`, no PR); the retry opened PR #1 and tracking Issue #2 (`2` proposed
sites: `public/client.js:2`, `public/app.mjs:2`; `manualInterventions: 1`; PR body
`2` automated fixes; risk `30/100 — medium`; migration tax 1 repo / 4 h / $400).
Squash merge `3596ccded2e5f483a0e7fb54a3b87f30a84428ba`; `ripplefix verify --pr 1 --sha
3596ccded2e5f483a0e7fb54a3b87f30a84428ba` returned `state: verified` (`verified: 2`,
`unverifiable: 0`, health `fresh`, failures 0, `lastSuccessfulScanAt`
`2026-12-26T11:14:07.389Z`), closed Issue #2 with `✅ **Verified at 3596ccded2e5.**
Every proposed call site is gone from the re-scan.`, and `ripplefix status --json`
showed `migrationFunnel: [{ state: verified, count: 1, hours: 4, cost: 400, currency:
USD }]` (`totalScans: 2`, `totalPRsOpened: 1`, `errorRate: 50` because the failed
first attempt is a scan row). Resetting the seed (main at
`cf43ef55fa7bf53517caa25c14d74f5ed62c3471`) and running `ripplefix verify --repo
ripplefix-labs/static-site` gave `state: regression` (`regression: 2`, `2 verified call
site(s) reappeared at HEAD`, health `fresh`) and reopened Issue #2 (`state_reason:
reopened`) with `🔁 **Regression at cf43ef55fa7b.**` listing `public/app.mjs:2` and
`public/client.js:2`; a verify call with `GITHUB_TOKEN=invalid` gave `state:
unverifiable` (`verified: 0`, `unverifiable: 2`, health `unreachable`, failures 1,
`lastSuccessfulScanAt` unchanged at `2026-12-26T11:17:30.226Z`) and left the Issue
open with no new comment. A final reset restored the seed files and closed Issue #2
with `Closed as part of the ripplefix-labs fixture reset.`; the fixture org is left in
seed state (only `main`, no `ripplefix/auto-fix-*` branches, PR #1 merged, Issue #2
closed). As on `web-checkout`, the rehearsal used the operator's `repo`-scoped token
(comments authored by `davidnitty`), not the `ripplefix-verify` App installation token;
webhook delivery was not exercised.
