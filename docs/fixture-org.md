# Fixture organization: `mantior-labs`

`mantior-labs` is the standing live fixture organization for Mantior. It exercises
`mantior discover --org` and the verification loop (fix -> PR -> tracking Issue ->
merge -> merge-SHA re-scan -> regression -> access loss) against real GitHub
repositories instead of mocks. The fixtures are deliberately small and private.

## Repositories

| Repository | Seed state | What it exercises |
| :--- | :--- | :--- |
| `mantior-labs/web-checkout` | Private, default branch `main`; `README.md`, `package.json`, `tsconfig.json`, `src/client.ts`, `src/users.ts` | `mantior discover --org mantior-labs` scans it as TypeScript AST (`package.json` + `tsconfig.json`) and finds two `email` call sites (`src/client.ts:11` property access and `src/users.ts:4` destructured binding). The rename diff `email` -> `emailAddress` with a `User.email` -> `User.emailAddress` mapping gives the deterministic fixer a full fix. |
| `mantior-labs/static-site` | Private, default branch `main`; `README.md`, `public/app.mjs`, `public/client.js` (no root manifest) | A manifest-less repository that contains code: `mantior discover --org mantior-labs` scans it with the regex fallback and reports `language: unknown`, `scanner: regex`, `confidence: low`, `status: call_sites` with three `email` matches (`public/app.mjs:2`, `public/app.mjs:3`, `public/client.js:2`). Its low-confidence call sites are still offered in `consumersToAdd` with `language: unknown`, and `mantior fix` scans it with the regex fallback. |
| `mantior-labs/docs-portal` | Private, default branch `main`; `README.md` only | A manifest-less documentation-only repository: `mantior discover` scans it with the regex fallback and reports `language: unknown`, `confidence: low`, `status: clean` (README only, so no matches). |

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
`web-checkout/data/seed.txt`, closes open `[Mantior]` tracking Issues, closes
open Mantior migration PRs, and deletes leftover `mantior/auto-fix-*` branches.
Merged PRs and closed Issues remain as history. It needs only Node >= 18 and a
classic `repo`-scoped token (or an equivalent fine-grained token with contents and
issues write access to all three repositories). `MANTIOR_FIXTURE_ORG` overrides the
organization name (any organization other than `mantior-labs` also needs `--force`);
never commit the token. A `PUT`/`DELETE` whose response is lost to a network timeout
is re-checked against the file contents, so a retry does not abort on its own first
write.

## Rehearsing `mantior discover --org`

Create a local OpenAPI pair where `User.email` is removed (or renamed) and a
`mantior.yaml` with `consumers: []` and those two specs, then run:

```bash
mantior discover --org mantior-labs --json -c mantior.yaml
```

Expected clean report after a reset:

- `summary`: `listed 3`, `scanned 3`, `withCallSites 2`, `clean 1`, `unverifiable 0`, `skipped 0`, `callSites 5`, `astCallSites 2`, `regexMatches 3`.
- `web-checkout`: `status: call_sites`, manifest `package.json`, language `typescript`, scanner `ast`, confidence `high`, sites `src/client.ts:11` and `src/users.ts:4` (target `email`).
- `static-site`: no manifest, `status: call_sites`, language `unknown`, scanner `regex`, confidence `low`, sites `public/app.mjs:2`, `public/app.mjs:3`, and `public/client.js:2` (target `email`).
- `docs-portal`: no manifest, `status: clean`, language `unknown`, scanner `regex`, confidence `low`, 0 call sites. The clean result is low-confidence evidence (README only; the fallback found nothing), not proof that the repository does not use the API.
- `consumersToAdd`: `[{ repo: https://github.com/mantior-labs/static-site.git, branch: main, language: unknown, platform: github }, { repo: https://github.com/mantior-labs/web-checkout.git, branch: main, language: typescript, platform: github }]`.
- `write: null`.

The text report adds `Low confidence: 2 without a recognized root manifest (language: unknown, regex fallback) - review before trusting clean results`, labels the `static-site` call sites `regex fallback (low confidence) - review`, and annotates `docs-portal` as `(low confidence)` under `Scanned with no matching call sites`. Running the same command with `--write` adds both consumers to `mantior.yaml`; the `static-site` entry is written with `language: unknown`, `platform: github`, and `branch: main`. Re-running `discover` after that shows its call sites as `already in mantior.yaml`.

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

1. Use a rename diff (`email` -> `emailAddress` in `User`) and a `mantior.yaml` with:
   `api.spec` / `api.reference_url` pointing at the specs, `consumers` containing
   `https://github.com/mantior-labs/web-checkout.git` (`main`, `typescript`, `github`),
   `mappings: [{ old_path: User.email, new_path: User.emailAddress }]`, `rules.auto_pr: true`,
   and `validation.enabled: false` for a fast rehearsal.
2. Run `mantior fix -c mantior.yaml --json` with `GITHUB_TOKEN` set and a disposable
   home (`USERPROFILE` / `HOME` pointing at a temp directory, so `~/.mantior/mantior.db`
   is isolated; set `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and
   `GIT_COMMITTER_EMAIL` for the PR commit).
   It opens a migration PR (`prsOpened: 1`) and a `[Mantior]` tracking Issue; if the
   Issue is missing, check the run log for the best-effort Issue warning (usually an
   `issues: write` permission gap).
3. Squash-merge the PR (`merge_method: squash`), then verify the same disposable home:
   `mantior verify --repo mantior-labs/web-checkout --pr <number> --sha <merge_commit_sha> --json -c mantior.yaml`.
   Expected: `state: verified`, both call sites verified, `observationHealth: fresh`,
   the tracking Issue closes with the `Verified at <sha>` comment, and `mantior status --json`
   reports the migration under `migrationFunnel` as `verified`.
4. Restore the seed files on `main` and run
   `mantior verify --repo mantior-labs/web-checkout --json -c mantior.yaml`.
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

`static-site` exercises the regex fallback for `mantior fix` without touching the
verification loop:

1. Use a rename diff (`email` -> `emailAddress` in `User`) with
   `mappings: [{ old_path: User.email, new_path: User.emailAddress }]` and a
   `mantior.yaml` whose single consumer is `https://github.com/mantior-labs/static-site.git`
   (`main`, `unknown`, `github`), with `rules.auto_pr: false` and
   `validation.enabled: false`.
2. Run `mantior fix --dry-run --json -c mantior.yaml` with `GITHUB_TOKEN` set and a
   disposable home. Expected: `status: success`, `changesDetected: 1`,
   `consumersScanned: 1`, `prsOpened: 0`, `errorsCount: 0`, and
   `dryRun.changedFiles: ["public/app.mjs", "public/client.js"]` (`risk: low`). The log
   shows `Language not supported, using regex fallback`, `Call sites located`
   `callSites: 3`, and deterministic fixes on `public/client.js:2` and
   `public/app.mjs:2`.
3. Read `manualInterventions` carefully: `public/app.mjs` has two call sites for the
   same property rename, and the deterministic fix rewrites every matching token in
   the file when it handles line 2. By the time it reaches the line 3 site the token is
   already renamed, so nothing is left to replace there and the site is recorded as a
   manual intervention (`manualInterventions: 1`) even though both files are fully
   rewritten. The full fix -> PR -> verify loop has not been rehearsed on
   `static-site`.

## Known limits of the fixtures

- A genuinely empty repository is not part of the fixture org; the `empty` path is
  covered by `organization-discovery.test.ts` and a local bare-repo check.
- `docs-portal` has no code at all; it exercises a low-confidence `clean` result.
  `static-site` exercises low-confidence regex matches (`call_sites` with three
  matches), writing a `language: unknown` consumer, and a regex-fallback
  `mantior fix --dry-run`; its fix -> PR -> verify loop is not rehearsed. A diff whose
  only searchable change is `schema_renamed` is reported `unverifiable` for
  regex-scanned and Python repositories (the regex and Python scanners search only
  `property_removed` and `property_renamed` by property name).
- The deterministic fixer is a property-token rename, not a scope-aware refactor: it
  rewrites matching tokens across the file. An explicit destructuring alias
  (`const { email: mail } = response;`) keeps its local name and only the property
  key is renamed (`const { emailAddress: mail } = response;`). When one file contains
  two call sites for the same rename, the first site's file-wide rewrite also renames
  the second; the second site is then counted under `manualInterventions` even though
  the file is fully rewritten (observed on `static-site` `public/app.mjs` lines 2-3).

## Live rehearsal record

On 2026-12-20 (v1.6.1), a full live rehearsal against these fixtures produced PR #1
and tracking Issue #2 on `mantior-labs/web-checkout`: `fix` opened both, squash merge
`5e47e2769e27d45afc457c3ccdd39aad5a62a036` re-scanned to `verified` and closed the
Issue, reverting the files produced `regression` and reopened the Issue, and a verify
call with an invalid token produced `unverifiable` (never `verified`). Two transient
clone timeouts during the merge verification kept `merged_unverified` and degraded
observation health `fresh` -> `stale` before the successful scan restored `fresh`.
The rehearsal ran with the operator's `repo`-scoped user token (local credential
manager), not the `mantior-verify` GitHub App installation token, so Issue #2 was
updated as `davidnitty`; the App's `issues: write` path was confirmed separately on
2026-12-19 (tracking Issue #32). Webhook delivery (`pull_request` closed and merged)
was not exercised because there is no public endpoint; the manual
`mantior verify --pr <n> --sha <sha>` and HEAD `verify` paths of the same service
were used.

On 2026-12-21 (v1.6.2), the manifest-less fallback path was exercised live against
`mantior-labs/static-site` (a private repository with no root manifest): the reset
script restored its seed files, and `mantior discover --org mantior-labs --json`
reported `listed 3`, `scanned 3`, `withCallSites 2`, `clean 1`, `unverifiable 0`,
`skipped 0`, `callSites 5`, `astCallSites 2`, `regexMatches 3`. A first attempt hit a
`docs-portal` clone timeout and honestly reported `docs-portal` as `unverifiable`;
the next attempt was clean. `discover --write --json` persisted `static-site` in
`mantior.yaml` with `language: unknown`, and `mantior fix --dry-run --json` on that
consumer reported `manualInterventions: 1` as described above. Only the dry-run was
performed for `static-site`; the full fix -> PR -> verify loop was not run for it.
The `web-checkout` verification loop record above is unchanged.
