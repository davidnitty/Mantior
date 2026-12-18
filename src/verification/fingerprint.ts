import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

import type { BreakingChange, BreakingChangeType } from '../diff/engine';
import type { CallSite } from '../scanner/ast-walker';

/**
 * Call-site fingerprints: the identity of a call site that survives commits.
 *
 * A fingerprint deliberately excludes the line number and the column. Line
 * numbers move whenever someone inserts an import, and a verification that
 * matches on `file:line` would report "call site gone" for a file that was
 * only reformatted. The line is kept in the database as a display hint,
 * never as part of the identity.
 *
 * The tuple is:
 *  - repo: repository slug (owner/repo);
 *  - filePath: repo-relative path, POSIX separators;
 *  - kind: how the consumer calls the API (HTTP, SDK method, GraphQL);
 *  - target: what is being called ("/v1/customers", "User.email", ...);
 *  - enclosingSymbol: the function/method the call sits in, when known;
 *  - change: the identity of the breaking change the site was found for.
 *
 * The change identity is part of the tuple so two different breaking changes
 * on the same target never collapse into one fingerprint - a collapse would
 * fake a full close on a half-fixed repository.
 */

/** How a consumer reaches the changed API. */
export type CallSiteKind = 'http_call' | 'sdk_method' | 'graphql_selection';

/** The identity of one call site: everything except the line number. */
export interface CallSiteFingerprint {
  /** Repository slug: owner/repo. */
  repo: string;
  /** Repo-relative file path, POSIX separators. */
  filePath: string;
  kind: CallSiteKind;
  target: string;
  /** Function or method the call sits in, when the scanner found one. */
  enclosingSymbol?: string;
  /** Identity of the breaking change the site was found for. */
  change: string;
}

const GRAPHQL_CHANGE_TYPES: ReadonlySet<BreakingChangeType> = new Set<BreakingChangeType>([
  'type_removed',
  'field_removed',
  'field_type_changed',
  'field_deprecated',
]);

/** Normalize a scanner path to a repo-relative POSIX path. */
export function normalizeFilePath(repoRoot: string, filePath: string): string {
  const absoluteOrRaw = isAbsolute(filePath) ? relative(repoRoot, filePath) : filePath;
  const posix = absoluteOrRaw.split(sep).join('/');
  return posix.startsWith('./') ? posix.slice(2) : posix;
}

/** Classify the change as an HTTP call, an SDK method or a GraphQL selection. */
export function classifyChange(change: BreakingChange): CallSiteKind {
  if (GRAPHQL_CHANGE_TYPES.has(change.type)) {
    return 'graphql_selection';
  }
  if ((change.path ?? '').startsWith('/')) {
    return 'http_call';
  }
  return 'sdk_method';
}

/** The identity of the breaking change, independent of the call site. */
export function changeIdentity(change: BreakingChange): string {
  return [
    change.type,
    change.path ?? '',
    change.schema ?? '',
    change.property ?? '',
    change.oldValue ?? '',
  ].join('|');
}

/** What the consumer calls: "/v1/customers", "User.email", "body.amount", ... */
export function changeTarget(change: BreakingChange): string {
  const kind = classifyChange(change);
  if (kind === 'http_call') {
    return change.path ?? change.oldValue ?? change.type;
  }
  if (kind === 'graphql_selection') {
    const base = change.schema ?? change.path ?? '';
    const field = change.property ?? change.oldValue ?? '';
    if (base !== '' && field !== '') {
      return `${base}.${field}`;
    }
    return field !== '' ? field : base !== '' ? base : change.type;
  }
  return change.property ?? change.oldValue ?? change.schema ?? change.type;
}

/** Hash the identity tuple. Line numbers are never part of it. */
export function fingerprintOf(identity: CallSiteFingerprint): string {
  const tuple = [
    identity.repo,
    identity.filePath,
    identity.kind,
    identity.target,
    identity.enclosingSymbol ?? '',
    identity.change,
  ];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

/** Everything needed to fingerprint one call site. */
export interface FingerprintInput {
  /** Repository slug (owner/repo). */
  repo: string;
  /** Root of the checkout the scanner ran on, used to relativize paths. */
  repoRoot: string;
  site: CallSite;
}

/** Fingerprint one call site and return both the hash and the identity. */
export function fingerprintCallSite(input: FingerprintInput): {
  fingerprint: string;
  identity: CallSiteFingerprint;
} {
  const change = input.site.change;
  const identity: CallSiteFingerprint = {
    repo: input.repo,
    filePath: normalizeFilePath(input.repoRoot, input.site.file),
    kind: classifyChange(change),
    target: changeTarget(change),
    enclosingSymbol: input.site.context.parentFunction,
    change: changeIdentity(change),
  };
  return { fingerprint: fingerprintOf(identity), identity };
}
