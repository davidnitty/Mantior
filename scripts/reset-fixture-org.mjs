#!/usr/bin/env node
/**
 * Reset the ripplefix-labs fixture organization to its documented seed state.
 *
 * Usage: GITHUB_TOKEN=... node scripts/reset-fixture-org.mjs [--dry-run] [--force]
 * Token: classic 'repo' scope (or equivalent) with write access to the three
 * fixture repositories. RIPPLEFIX_FIXTURE_ORG overrides the organization name
 * (the pre-rename MANTIOR_FIXTURE_ORG is still accepted with a warning).
 * ripplefix-labs and its pre-rename name mantior-labs are accepted without
 * --force; any other organization requires it.
 *
 * Restores every seed file, removes the temporary size-probe file, closes
 * open [Ripplefix] (or legacy [Mantior]) tracking Issues and migration PRs,
 * and deletes leftover ripplefix/auto-fix-* (or legacy mantior/auto-fix-*)
 * branches. Merged PRs and closed Issues stay as history.
 * See docs/fixture-org.md.
 */
const API = 'https://api.github.com';
const TOKEN = process.env.GITHUB_TOKEN ?? '';
const KNOWN_ORGS = new Set(['ripplefix-labs', 'mantior-labs']);
const LEGACY_ORG = 'mantior-labs';
if (process.env.RIPPLEFIX_FIXTURE_ORG === undefined && process.env.MANTIOR_FIXTURE_ORG) {
  console.warn('MANTIOR_FIXTURE_ORG is deprecated; use RIPPLEFIX_FIXTURE_ORG instead.');
}
const ORG = process.env.RIPPLEFIX_FIXTURE_ORG ?? process.env.MANTIOR_FIXTURE_ORG ?? 'ripplefix-labs';
const DRY_RUN = process.argv.includes('--dry-run');
const FORCE = process.argv.includes('--force');

if (TOKEN === '') {
  console.error('GITHUB_TOKEN is required (repo write access to the fixture repositories).');
  process.exit(1);
}

if (!KNOWN_ORGS.has(ORG) && !FORCE) {
  console.error(
    'Refusing to reset ' + ORG + ': ripplefix-labs is the documented fixture organization (legacy mantior-labs is also accepted). Pass --force to reset another organization.'
  );
  process.exit(1);
}
if (ORG === LEGACY_ORG) {
  console.warn('mantior-labs is the legacy fixture organization name; rename the organization to ripplefix-labs.');
}

const SEEDS = {
  'web-checkout': {
    'package.json': `{
  "name": "web-checkout",
  "version": "1.0.0",
  "private": true
}
`,
    'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2020",
    "module": "commonjs",
    "strict": true
  }
}
`,
    'README.md': `# web-checkout

Live fixture for ripplefix discover and the verification loop (TypeScript consumer).
Seed state and reset instructions live in docs/fixture-org.md in the Ripplefix repository.
`,
    'src/client.ts': `export interface User {
  id: string;
  email: string;
  name: string;
}

export async function loadCurrentUser(apiClient: {
  get(path: string): Promise<{ data: User }>;
}): Promise<string> {
  const response = await apiClient.get('/users/me');
  return response.data.email;
}
`,
    'src/users.ts': `import type { User } from './client';

export function extractEmail(response: { data: User }): string {
  const { email } = response;
  return email;
}
`,
  },
  'docs-portal': {
    'README.md': `# docs-portal

Live fixture for ripplefix discover --org ripplefix-labs (documentation only, no root manifest):
scanned with the regex fallback and reported language: unknown, confidence: low, clean.
`,
  },
  'static-site': {
    'README.md': `# static-site

Live fixture for ripplefix discover --org ripplefix-labs (manifest-less JavaScript site):
scanned with the regex fallback and reported language: unknown, scanner: regex,
confidence: low, with low-confidence call sites offered as consumers.
`,
    'public/app.mjs': `export async function loadUser(response) {
  const { email } = response;
  return email;
}
`,
    'public/client.js': `export function displayUser(response) {
  return response.data.email;
}
`,
  },
};

const DELETE_PATHS = { 'web-checkout': ['data/seed.txt'] };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(method, path, options) {
  const body = options && options.body;
  const allow404 = options && options.allow404;
  const url = API + path;
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const headers = {
        Authorization: 'Bearer ' + TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ripplefix-fixture-reset',
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (allow404 && response.status === 404) {
        return undefined;
      }
      if (!response.ok) {
        const text = await response.text();
        const error = new Error(method + ' ' + path + ' -> ' + response.status + ' ' + text.slice(0, 200));
        error.status = response.status;
        throw error;
      }
      if (response.status === 204) {
        return undefined;
      }
      return await response.json();
    } catch (error) {
      lastError = error;
      const status = error && error.status;
      if (status !== undefined && status < 500 && status !== 429) {
        break;
      }
      if (attempt < 4) {
        await sleep(1500 * attempt);
      }
    }
  }
  throw lastError;
}

function encode(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

function decode(base64) {
  return Buffer.from(String(base64).split('\n').join(''), 'base64').toString('utf8');
}

async function resetFile(repo, filePath, content) {
  const existing = await request('GET', '/repos/' + ORG + '/' + repo + '/contents/' + filePath + '?ref=main', { allow404: true });
  if (existing && decode(existing.content) === content) {
    console.log('unchanged ' + repo + '/' + filePath);
    return;
  }
  console.log((DRY_RUN ? 'would restore ' : 'restoring ') + repo + '/' + filePath);
  if (DRY_RUN) {
    return;
  }
  const body = { message: 'fixture reset: restore seed ' + filePath, content: encode(content), branch: 'main' };
  if (existing) {
    body.sha = existing.sha;
  }
  const path = '/repos/' + ORG + '/' + repo + '/contents/' + filePath;
  try {
    await request('PUT', path, { body });
  } catch (error) {
    // A retried PUT can race its own first attempt (the server applied it but
    // the response was lost), which GitHub answers with a 409/422 sha mismatch.
    if (error && (error.status === 409 || error.status === 422)) {
      const after = await request('GET', path + '?ref=main', { allow404: true });
      if (after && decode(after.content) === content) {
        console.log('already restored ' + repo + '/' + filePath);
        return;
      }
    }
    throw error;
  }
}

async function removeFile(repo, filePath) {
  const existing = await request('GET', '/repos/' + ORG + '/' + repo + '/contents/' + filePath + '?ref=main', { allow404: true });
  if (!existing) {
    return;
  }
  console.log((DRY_RUN ? 'would remove ' : 'removing ') + repo + '/' + filePath);
  if (DRY_RUN) {
    return;
  }
  const path = '/repos/' + ORG + '/' + repo + '/contents/' + filePath;
  try {
    await request('DELETE', path, {
      body: { message: 'fixture reset: remove ' + filePath, sha: existing.sha, branch: 'main' },
    });
  } catch (error) {
    if (error && (error.status === 404 || error.status === 409 || error.status === 422)) {
      const after = await request('GET', path + '?ref=main', { allow404: true });
      if (!after) {
        console.log('already removed ' + repo + '/' + filePath);
        return;
      }
    }
    throw error;
  }
}

async function closeRipplefixIssues(repo) {
  const issues = await request('GET', '/repos/' + ORG + '/' + repo + '/issues?state=open&per_page=100');
  for (const issue of Array.isArray(issues) ? issues : []) {
    const title = String(issue.title);
    if (issue.pull_request || !(title.startsWith('[Ripplefix]') || title.startsWith('[Mantior]'))) {
      continue;
    }
    console.log((DRY_RUN ? 'would close ' : 'closing ') + 'Issue #' + issue.number + ' ' + issue.title);
    if (DRY_RUN) {
      continue;
    }
    await request('POST', '/repos/' + ORG + '/' + repo + '/issues/' + issue.number + '/comments', {
      body: { body: 'Closed as part of the ' + ORG + ' fixture reset.' },
    });
    await request('PATCH', '/repos/' + ORG + '/' + repo + '/issues/' + issue.number, {
      body: { state: 'closed', state_reason: 'completed' },
    });
  }
}

async function closeRipplefixPullRequests(repo) {
  const pulls = await request('GET', '/repos/' + ORG + '/' + repo + '/pulls?state=open&per_page=100');
  for (const pull of Array.isArray(pulls) ? pulls : []) {
    const branch = String(pull.head && pull.head.ref);
    const title = String(pull.title);
    const isFixtureOffer =
      title.includes('[Ripplefix]') ||
      title.includes('[Mantior]') ||
      branch.startsWith('ripplefix/auto-fix-') ||
      branch.startsWith('mantior/auto-fix-');
    if (!isFixtureOffer) {
      continue;
    }
    console.log((DRY_RUN ? 'would close ' : 'closing ') + 'PR #' + pull.number + ' ' + pull.title);
    if (DRY_RUN) {
      continue;
    }
    await request('PATCH', '/repos/' + ORG + '/' + repo + '/pulls/' + pull.number, { body: { state: 'closed' } });
  }
  for (const prefix of ['ripplefix/auto-fix-', 'mantior/auto-fix-']) {
    const refs = await request('GET', '/repos/' + ORG + '/' + repo + '/git/matching-refs/heads/' + prefix, { allow404: true });
    for (const ref of Array.isArray(refs) ? refs : []) {
      const branch = String(ref.ref).split('refs/heads/').pop();
      console.log((DRY_RUN ? 'would delete ' : 'deleting ') + 'branch ' + branch);
      if (!DRY_RUN) {
        try {
          await request('DELETE', '/repos/' + ORG + '/' + repo + '/git/refs/heads/' + branch, { allow404: true });
        } catch (error) {
          if (!(error && (error.status === 404 || error.status === 422))) {
            throw error;
          }
        }
      }
    }
  }
}

async function main() {
  for (const [repo, files] of Object.entries(SEEDS)) {
    for (const [filePath, content] of Object.entries(files)) {
      await resetFile(repo, filePath, content);
    }
    for (const filePath of DELETE_PATHS[repo] ?? []) {
      await removeFile(repo, filePath);
    }
    await closeRipplefixPullRequests(repo);
    await closeRipplefixIssues(repo);
  }
  console.log(DRY_RUN ? 'dry run complete: nothing was written' : 'fixture organization ' + ORG + ' reset complete');
}

main().catch(error => {
  console.error('fixture reset failed:', error && error.message ? error.message : error);
  process.exit(1);
});
