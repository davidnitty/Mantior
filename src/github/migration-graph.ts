import type { BreakingChange } from '../diff/engine';
import type { CallSite } from '../scanner/ast-walker';

/**
 * The migration graph: the API change, the consumer repository and the call
 * sites that still use it, drawn as a diagram.
 *
 * A pull request body that says "12 AST fixes applied" proves nothing about
 * blast radius. A diagram shows where the change lands: which spec endpoint
 * broke, which repository depends on it, and which files have to change.
 *
 * The output is Mermaid source, so it renders on GitHub, in the dashboard and
 * in any Markdown viewer that supports Mermaid.
 */

/** Maximum change nodes in the graph; beyond this the PR body becomes a spreadsheet. */
const MAX_CHANGE_NODES = 6;

/** Maximum call-site nodes in the graph. */
const MAX_CALL_SITE_NODES = 8;

/** What the graph is built from. */
export interface MigrationGraphInput {
  /** The consumer repository the pull request targets. */
  repo: string;
  /** The changes this migration carries. */
  changes: readonly BreakingChange[];
  /** The call sites the scanner found in the consumer. */
  callSites: readonly CallSite[];
  /** The files the fixer changed in the consumer. */
  fixedFiles?: readonly string[];
}

/**
 * Strip the characters that would break a Mermaid label and collapse the
 * whitespace. Repository names, file paths and change messages are untrusted
 * input in the general case, so they never reach the diagram verbatim.
 */
function sanitize(value: string, maxLength = 60): string {
  const cleaned = value
    .replace(/["<>{}|;\u0060[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) {
    return 'unknown';
  }
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}...` : cleaned;
}

/** The identity of a change: two changes with the same key are the same change. */
function changeKey(change: BreakingChange): string {
  return [change.type, change.path ?? '', change.schema ?? '', change.property ?? ''].join('|');
}

/** The most specific identifier a change carries. */
function changeDetail(change: BreakingChange): string {
  if (change.path) {
    return change.path;
  }
  if (change.property) {
    return change.newProperty ? `${change.property} -> ${change.newProperty}` : change.property;
  }
  if (change.schema) {
    return change.schema;
  }
  if (change.oldValue) {
    return change.oldValue;
  }
  return change.message;
}

/** The label of a change node. */
function changeLabel(change: BreakingChange): string {
  const detail = sanitize(changeDetail(change), 44);
  return `${change.type}<br/>${detail}`;
}

/** Distinct changes, in a stable order. */
function distinctChanges(changes: readonly BreakingChange[]): BreakingChange[] {
  const seen = new Set<string>();
  const result: BreakingChange[] = [];
  for (const change of changes) {
    const key = changeKey(change);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(change);
  }
  return result;
}

/**
 * Build the Mermaid source of the migration graph.
 *
 * Returns an empty string when there is nothing to draw, so callers can
 * simply skip the section.
 */
export function generateMigrationGraph(input: MigrationGraphInput): string {
  const changes = distinctChanges(input.changes);
  if (changes.length === 0) {
    return '';
  }

  const repoLabel = sanitize(input.repo, 44);
  const filesChanged = input.fixedFiles?.length ?? 0;
  const repoNodeLabel =
    filesChanged > 0 ? `${repoLabel}<br/>${filesChanged} file(s) changed` : repoLabel;

  const callsByChange = new Map<string, CallSite[]>();
  for (const site of input.callSites) {
    const key = changeKey(site.change);
    const bucket = callsByChange.get(key);
    if (bucket) {
      bucket.push(site);
    } else {
      callsByChange.set(key, [site]);
    }
  }

  const lines: string[] = ['graph LR'];
  lines.push('  SPEC["API spec"]');
  lines.push(`  REPO["${repoNodeLabel}"]`);

  const drawn = changes.slice(0, MAX_CHANGE_NODES);
  const changeNodeIds = new Map<string, string>();
  drawn.forEach((change, index) => {
    const id = `C${index + 1}`;
    changeNodeIds.set(changeKey(change), id);
    lines.push(`  ${id}["${changeLabel(change)}"]`);
    lines.push(`  SPEC -->|"${change.severity}"| ${id}`);
  });

  let siteCount = 0;
  let totalSites = 0;
  for (const change of drawn) {
    const id = changeNodeIds.get(changeKey(change)) as string;
    const sites = [...(callsByChange.get(changeKey(change)) ?? [])].sort((a, b) =>
      a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file),
    );
    totalSites += sites.length;

    if (sites.length === 0) {
      lines.push(`  ${id} -->|"no call sites here"| REPO`);
      continue;
    }

    lines.push(`  ${id} -->|"${sites.length} call site(s)"| REPO`);
    for (const site of sites) {
      if (siteCount >= MAX_CALL_SITE_NODES) {
        break;
      }
      siteCount += 1;
      const siteId = `S${siteCount}`;
      const location = sanitize(`${site.file}:${site.line}`, 52);
      lines.push(`  ${siteId}["${location}"]`);
      lines.push(`  ${id} --> ${siteId}`);
    }
  }

  if (totalSites > siteCount) {
    const overflowId = `S${siteCount + 1}`;
    lines.push(`  ${overflowId}["+${totalSites - siteCount} more call sites"]`);
    lines.push(`  REPO --> ${overflowId}`);
  }

  return lines.join('\n');
}
