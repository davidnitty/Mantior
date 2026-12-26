import { dump, load } from 'js-yaml';

import { repoSlugFromUrl } from './manifest';

/** One consumer entry to add to ripplefix.yaml. */
export interface DiscoveredConsumer {
  repo: string;
  branch: string;
  language: string;
  platform?: string;
}

export interface MergeConsumersResult {
  yaml: string;
  added: DiscoveredConsumer[];
  existing: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function consumerKey(repo: string): string {
  return repoSlugFromUrl(repo) ?? repo.trim().toLowerCase();
}

/**
 * Merge discovered consumers into a ripplefix.yaml document.
 *
 * Existing consumers are matched by normalized owner/name (so ssh URLs, .git
 * suffixes and letter case do not create duplicates) and never rewritten.
 * The document is rewritten from its parsed YAML, so comments are not
 * preserved; callers must treat --write as an explicit edit to the config.
 */
export function mergeDiscoveredConsumers(
  yamlText: string,
  entries: readonly DiscoveredConsumer[],
): MergeConsumersResult {
  let document: unknown;
  try {
    document = load(yamlText);
  } catch (error) {
    throw new Error(
      'Could not parse ripplefix.yaml: ' + (error instanceof Error ? error.message : String(error)),
    );
  }
  if (!isRecord(document)) {
    throw new Error('ripplefix.yaml is not a YAML mapping; add the consumers manually.');
  }
  const rawConsumers = document.consumers;
  let consumers: unknown[];
  if (rawConsumers === undefined || rawConsumers === null) {
    consumers = [];
  } else if (Array.isArray(rawConsumers)) {
    consumers = [...(rawConsumers as unknown[])];
  } else {
    throw new Error('ripplefix.yaml consumers must be a list; add the consumers manually.');
  }
  const known = new Set<string>();
  for (const consumer of consumers) {
    if (isRecord(consumer) && typeof consumer.repo === 'string' && consumer.repo.trim() !== '') {
      known.add(consumerKey(consumer.repo));
    }
  }
  const added: DiscoveredConsumer[] = [];
  const existing: string[] = [];
  for (const entry of entries) {
    const key = consumerKey(entry.repo);
    if (known.has(key)) {
      existing.push(entry.repo);
      continue;
    }
    known.add(key);
    added.push(entry);
    const next: Record<string, unknown> = {
      repo: entry.repo,
      branch: entry.branch,
      language: entry.language,
    };
    if (entry.platform !== undefined) {
      next.platform = entry.platform;
    }
    consumers.push(next);
  }
  document.consumers = consumers;
  let yaml = dump(document, { lineWidth: -1, noRefs: true, sortKeys: false });
  if (!yaml.endsWith('\n')) {
    yaml += '\n';
  }
  return { yaml, added, existing };
}
