import type { BreakingChange } from '../diff/engine';
import type {
  OrganizationDiscoveryClient,
  OrganizationRepository,
  PlatformKind,
  RepoRef,
} from '../platforms/platform';
import { ASTWalker, type CallSite } from '../scanner/ast-walker';
import { RepoCloner } from '../scanner/repo-cloner';
import { normalizeFilePath } from '../verification/fingerprint';

import { detectManifest, readRootEntries, repoSlugFromUrl, type ScannerKind } from './manifest';

/** Change types the existing scanners can locate in code. */
export const SEARCHABLE_CHANGE_TYPES: readonly BreakingChange['type'][] = [
  'property_removed',
  'property_renamed',
  'schema_renamed',
];

/** Whether the scanners can look for this kind of change in code. */
export function isSearchableChange(change: BreakingChange): boolean {
  return SEARCHABLE_CHANGE_TYPES.includes(change.type);
}

/** Why a repository was not scanned. */
export type DiscoverSkipReason = 'archived' | 'fork' | 'disabled' | 'empty';

/** Language reported for a repository scanned without a recognized root manifest. */
export const FALLBACK_LANGUAGE = 'unknown';

/**
 * How confident the scan target is: 'high' when a recognized root manifest
 * named the scan language, 'low' when the repository had no recognized root
 * manifest and was scanned with the regex fallback in language "unknown".
 * The scanner field separately says whether matches came from an AST or the
 * regex fallback.
 */
export type DiscoverConfidence = 'high' | 'low';

export interface DiscoveredCallSite {
  file: string;
  line: number;
  target: string;
  changeType: BreakingChange['type'];
  message: string;
}

export interface DiscoveredRepository {
  fullName: string;
  owner: string;
  name: string;
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
  apiLanguage?: string;
  status: 'call_sites' | 'clean' | 'unverifiable' | 'skipped';
  skipReason?: DiscoverSkipReason;
  manifest?: string;
  language?: string;
  scanner?: ScannerKind;
  confidence?: DiscoverConfidence;
  configured: boolean;
  callSites: DiscoveredCallSite[];
  detail?: string;
}

export interface DiscoverSkipEntry {
  fullName: string;
  reason: DiscoverSkipReason;
}

export interface DiscoverUnverifiableEntry {
  fullName: string;
  detail: string;
}

export interface DiscoverSummary {
  listed: number;
  scanned: number;
  withCallSites: number;
  clean: number;
  unverifiable: number;
  skipped: number;
  callSites: number;
  astCallSites: number;
  regexMatches: number;
}

export interface DiscoverReport {
  org: string;
  platform: PlatformKind;
  generatedAt: string;
  changesConsidered: number;
  searchableChanges: number;
  summary: DiscoverSummary;
  skipped: DiscoverSkipEntry[];
  unverifiable: DiscoverUnverifiableEntry[];
  repositories: DiscoveredRepository[];
  limits: string[];
}

export interface DiscoverOptions {
  org: string;
  changes: readonly BreakingChange[];
  platform?: PlatformKind;
  configuredRepositories?: readonly string[];
  onProgress?: (message: string) => void;
}

export type DiscoveryCloner = Pick<RepoCloner, 'clone' | 'cleanup'>;
export type DiscoveryWalker = Pick<ASTWalker, 'findCallSites' | 'scannerAvailable'>;

export interface DiscoverDeps {
  client?: OrganizationDiscoveryClient | undefined;
  cloner?: DiscoveryCloner | undefined;
  walker?: DiscoveryWalker | undefined;
}

function emptySummary(): DiscoverSummary {
  return {
    listed: 0,
    scanned: 0,
    withCallSites: 0,
    clean: 0,
    unverifiable: 0,
    skipped: 0,
    callSites: 0,
    astCallSites: 0,
    regexMatches: 0,
  };
}

function callSiteTarget(change: BreakingChange): string {
  return change.property ?? change.oldValue ?? change.schema ?? change.path ?? change.message;
}

function preSkipReason(repo: OrganizationRepository): DiscoverSkipReason | undefined {
  if (repo.archived) {
    return 'archived';
  }
  if (repo.fork) {
    return 'fork';
  }
  if (repo.disabled === true) {
    return 'disabled';
  }
  return undefined;
}

/**
 * The branch a candidate is cloned at, or undefined for a branchless clone.
 *
 * The platform's size field cannot prove emptiness: GitHub calculates it lazily
 * and reports 0 for small and freshly created repositories that contain commits
 * and files. A repository reported as 0 KB may be empty or not, so it is cloned
 * without --branch (git refuses a branch-named clone of an empty repository)
 * and classified from the checkout instead of being skipped.
 */
function cloneBranch(repo: OrganizationRepository, defaultBranch: string): string | undefined {
  return repo.size === 0 ? undefined : defaultBranch;
}

function hostOf(repo: OrganizationRepository): string {
  try {
    return new URL(repo.htmlUrl).host;
  } catch {
    return 'github.com';
  }
}

/** Whether a property-name scanner (Python or regex fallback) has a change it can search for. */
function propertyNameChangesSearchable(changes: readonly BreakingChange[]): boolean {
  return changes.some(
    change =>
      (change.type === 'property_removed' || change.type === 'property_renamed') &&
      change.property !== undefined &&
      change.property.length > 0,
  );
}

/** Strip credentials and tokens from an error message before reporting it. */
function sanitizeDetail(error: unknown): string {
  let text = error instanceof Error ? error.message : String(error);
  text = text.replace(/(\w+:\/\/)[^@/\s]+@/g, '$1');
  text = text.replace(/x-access-token:[^@\s]+@/gi, 'x-access-token:[redacted]@');
  text = text.replace(/gh[sopur]_[A-Za-z0-9_]+/g, '[redacted]');
  text = text.replace(/github_pat_[A-Za-z0-9_]+/g, '[redacted]');
  return text.length > 300 ? text.slice(0, 297) + '...' : text;
}

/** What organization discovery cannot see, stated in every report. */
export function buildDiscoveryLimits(org: string, platform: PlatformKind): string[] {
  return [
    'Only repositories the REST repositories API returns for the ' +
      platform +
      ' organization "' +
      org +
      '" are visible; repositories in other organizations, forks, archived repositories, disabled repositories and empty repositories are skipped, and repositories the token cannot read are not listed.',
    'Each repository is scanned in the language its root manifest names (package.json or tsconfig for TypeScript/JavaScript, Python manifests, go.mod, Maven or Gradle, Gemfile); packages inside monorepo subdirectories are not detected. A repository whose root has no recognized manifest is still scanned with the regex fallback and reported with language "unknown" and confidence "low", so its call sites and its clean result need review. Confidence is "high" when a root manifest chose the language and "low" when the regex fallback ran without one; the scanner field separately says whether matches came from an AST or the regex fallback.',
    'Each candidate is shallow-cloned at its default branch only; other branches, tags and open pull requests are not scanned.',
    'Call sites are static scanner results: TypeScript/JavaScript use ts-morph AST walking (the only scanner that locates schema_renamed), Python uses the local python interpreter ast module (Python repositories cannot be scanned when no interpreter is available and are reported unverifiable, never clean), and other languages - including repositories without a recognized manifest - use a regex fallback of line-by-line property-name matching over **/*.{ts,tsx,js,jsx,mjs,cjs,py,go,java,rb} whose matches need review. The Python scanner and the regex fallback search only property_removed and property_renamed by property name and cannot locate schema_renamed, so a repository scanned by either whose only searchable changes are schema_renamed is reported unverifiable, never clean. Runtime traffic, dynamic property access, generated code and minified bundles are not visible.',
    'Only change types the scanner can locate in code are searched (property_removed, property_renamed, schema_renamed); other changes in the API diff are not searched.',
  ];
}

/**
 * List an organization's repositories, shallow-clone each candidate at its
 * default branch and run the existing call-site scanner: in the language its
 * root manifest names, or with the regex fallback (language "unknown", low
 * confidence) when the root has no recognized manifest.
 *
 * Read-only: nothing is written to the platform or to SQLite. Repositories
 * that cannot be inspected are reported as unverifiable, never as clean, and
 * every failure is isolated to the repository it happened on.
 */
export async function discoverOrganization(
  options: DiscoverOptions,
  deps: DiscoverDeps = {},
): Promise<DiscoverReport> {
  const platform = options.platform ?? 'github';
  const searchable = options.changes.filter(isSearchableChange);
  const limits = buildDiscoveryLimits(options.org, platform);
  const report: DiscoverReport = {
    org: options.org,
    platform,
    generatedAt: new Date().toISOString(),
    changesConsidered: options.changes.length,
    searchableChanges: searchable.length,
    summary: emptySummary(),
    skipped: [],
    unverifiable: [],
    repositories: [],
    limits,
  };
  if (searchable.length === 0) {
    return report;
  }
  const client = deps.client;
  if (client === undefined) {
    throw new Error('A platform client is required to list organization repositories.');
  }
  const cloner: DiscoveryCloner = deps.cloner ?? new RepoCloner();
  const walker: DiscoveryWalker = deps.walker ?? new ASTWalker();
  const configuredSlugs = new Set<string>();
  for (const configured of options.configuredRepositories ?? []) {
    const slug = repoSlugFromUrl(configured);
    if (slug !== undefined) {
      configuredSlugs.add(slug);
    }
  }

  options.onProgress?.('Listing repositories of ' + options.org + ' on ' + platform);
  const listed = await client.listOrganizationRepositories(options.org);
  const repositories = [...listed].sort((a, b) => a.fullName.localeCompare(b.fullName));
  let scanned = 0;

  for (const repo of repositories) {
    const base: DiscoveredRepository = {
      fullName: repo.fullName,
      owner: repo.owner,
      name: repo.name,
      htmlUrl: repo.htmlUrl,
      defaultBranch: repo.defaultBranch || 'main',
      private: repo.private,
      apiLanguage: repo.language,
      status: 'skipped',
      configured: configuredSlugs.has(repo.fullName.toLowerCase()),
      callSites: [],
    };
    const skipReason = preSkipReason(repo);
    if (skipReason !== undefined) {
      report.repositories.push({ ...base, skipReason });
      report.skipped.push({ fullName: repo.fullName, reason: skipReason });
      continue;
    }

    options.onProgress?.('Checking ' + repo.fullName);
    const ref: RepoRef = {
      platform,
      host: hostOf(repo),
      owner: repo.owner,
      repo: repo.name,
      fullPath: repo.fullName,
    };
    let dir: string | undefined;
    let stage: 'clone' | 'root' | 'scan' = 'clone';
    try {
      const url = client.authenticatedRemoteUrl(ref, repo.owner);
      const checkout = await cloner.clone(url, cloneBranch(repo, base.defaultBranch));
      dir = checkout;

      stage = 'root';
      const entries = await readRootEntries(checkout);
      if (entries.length === 0) {
        report.repositories.push({ ...base, skipReason: 'empty' });
        report.skipped.push({ fullName: repo.fullName, reason: 'empty' });
        continue;
      }
      const detected = detectManifest(entries);
      const language = detected?.language ?? FALLBACK_LANGUAGE;
      const scanner: ScannerKind = detected?.scanner ?? 'regex';
      const confidence: DiscoverConfidence = detected === undefined ? 'low' : 'high';
      const detection =
        detected === undefined
          ? { language, scanner, confidence }
          : { manifest: detected.manifest, language, scanner, confidence };

      stage = 'scan';
      if (!(await walker.scannerAvailable(language))) {
        const detail =
          language +
          ' scanner is not available in this environment (a local Python interpreter is required for Python repositories)';
        report.repositories.push({
          ...base,
          status: 'unverifiable',
          ...detection,
          detail,
        });
        report.unverifiable.push({ fullName: repo.fullName, detail });
        continue;
      }

      const scannerSearchesSomething =
        language === 'typescript' || language === 'javascript'
          ? true
          : propertyNameChangesSearchable(options.changes);
      if (!scannerSearchesSomething) {
        const detail =
          (scanner === 'regex'
            ? 'the regex fallback cannot search these changes: '
            : 'the ' + language + ' scanner cannot search these changes: ') +
          'only property_removed and property_renamed with a property name are searched';
        report.repositories.push({
          ...base,
          status: 'unverifiable',
          ...detection,
          detail,
        });
        report.unverifiable.push({ fullName: repo.fullName, detail });
        continue;
      }

      const sites: CallSite[] = await walker.findCallSites(
        checkout,
        [...options.changes],
        language,
      );
      scanned += 1;
      const callSites: DiscoveredCallSite[] = sites.map(site => ({
        file: normalizeFilePath(checkout, site.file),
        line: site.line,
        target: callSiteTarget(site.change),
        changeType: site.change.type,
        message: site.change.message,
      }));
      callSites.sort(
        (a, b) =>
          a.file.localeCompare(b.file) || a.line - b.line || a.target.localeCompare(b.target),
      );
      report.repositories.push({
        ...base,
        status: callSites.length > 0 ? 'call_sites' : 'clean',
        ...detection,
        callSites,
      });
    } catch (error) {
      const prefix =
        stage === 'clone'
          ? 'clone failed: '
          : stage === 'root'
            ? 'could not read the repository root: '
            : 'scan failed: ';
      const detail = prefix + sanitizeDetail(error);
      report.repositories.push({ ...base, status: 'unverifiable', detail });
      report.unverifiable.push({ fullName: repo.fullName, detail });
    } finally {
      if (dir !== undefined) {
        await cloner.cleanup(dir).catch(() => undefined);
      }
    }
  }

  const withCallSites = report.repositories.filter(repo => repo.callSites.length > 0);
  report.summary = {
    listed: repositories.length,
    scanned,
    withCallSites: withCallSites.length,
    clean: report.repositories.filter(repo => repo.status === 'clean').length,
    unverifiable: report.unverifiable.length,
    skipped: report.skipped.length,
    callSites: withCallSites.reduce((total, repo) => total + repo.callSites.length, 0),
    astCallSites: withCallSites.reduce(
      (total, repo) => total + (repo.scanner === 'ast' ? repo.callSites.length : 0),
      0,
    ),
    regexMatches: withCallSites.reduce(
      (total, repo) => total + (repo.scanner === 'regex' ? repo.callSites.length : 0),
      0,
    ),
  };
  return report;
}
