import type { BreakingChange } from '../diff/engine';

import type { MigrationState } from './state';

/**
 * The Markdown bodies of the tracking Issue and its verification comments.
 * Kept as pure functions so the wording is covered by tests.
 */

/** One call site as shown in an Issue or a comment. */
export interface IssueSite {
  filePath: string;
  target: string;
  line?: number;
  state?: string;
  detail?: string;
}

function location(site: IssueSite): string {
  return site.line === undefined ? site.filePath : site.filePath + ':' + String(site.line);
}

/** The title of the tracking Issue for a migration. */
export function migrationIssueTitle(apiName: string, siteCount: number): string {
  return '[Ripplefix] Migrate to ' + apiName + ': ' + String(siteCount) + ' call site(s) to update';
}

/** The body of the tracking Issue opened when the migration PR is opened. */
export function migrationIssueBody(input: {
  apiName: string;
  prUrl: string;
  changes: readonly BreakingChange[];
  sites: readonly IssueSite[];
}): string {
  const out: string[] = [];
  out.push(
    'Ripplefix opened a migration pull request for ' + input.apiName + ': ' + input.prUrl,
    '',
  );
  out.push('## Breaking changes', '');
  for (const change of input.changes) {
    out.push('- **' + change.type + '**: ' + change.message);
  }
  out.push('', '## Call sites', '');
  if (input.sites.length === 0) {
    out.push('_The scanner found no call sites in this repository._');
  } else {
    for (const site of input.sites) {
      const suffix = site.state === undefined ? '' : ' - ' + site.state;
      out.push('- `' + location(site) + '` - `' + site.target + '`' + suffix);
    }
  }
  out.push(
    '',
    '_This Issue closes only when every proposed call site is re-scanned after the pull request merges and the fingerprint is gone._',
    '',
  );
  return out.join('\n');
}

/** The comment posted after a verification check (merge SHA or HEAD). */
export function verificationComment(input: {
  state: MigrationState;
  sha?: string;
  detail?: string;
  sites: readonly IssueSite[];
}): string {
  const at = input.sha === undefined ? '' : ' at ' + input.sha.slice(0, 12);
  const out: string[] = [];
  switch (input.state) {
    case 'verified':
      out.push('✅ **Verified' + at + '.** Every proposed call site is gone from the re-scan.');
      break;
    case 'partial': {
      out.push('⚠️ **Partial' + at + '.** Some call sites are still present and need a human:', '');
      for (const site of input.sites.filter(
        item => item.state === 'partial' || item.state === 'unverifiable',
      )) {
        const suffix = site.detail === undefined ? '' : ' (' + site.detail + ')';
        out.push('- `' + location(site) + '` - `' + site.target + '`' + suffix);
      }
      break;
    }
    case 'regression': {
      out.push('🔁 **Regression' + at + '.** A call site that was verified has reappeared:', '');
      for (const site of input.sites.filter(item => item.state === 'regression')) {
        out.push('- `' + location(site) + '` - `' + site.target + '`');
      }
      break;
    }
    case 'unverifiable': {
      const detail = input.detail === undefined ? '' : ' (' + input.detail + ')';
      out.push(
        '❓ **Unverifiable' +
          at +
          '.** Ripplefix could not re-scan this repository' +
          detail +
          '. Silence is not success; the Issue stays open.',
      );
      break;
    }
    case 'abandoned':
      out.push('🚫 **Abandoned.** The migration pull request was closed without merging.');
      break;
    default:
      out.push('🔄 **State: ' + input.state + '.**');
  }
  return out.join('\n');
}
