import { describe, expect, it } from '@jest/globals';
import { load } from 'js-yaml';

import { validateConfig } from '../../config/schema';
import { mergeDiscoveredConsumers, type DiscoveredConsumer } from '../config-writer';

const TOKEN_PLACEHOLDER = '$' + '{GITHUB_TOKEN}';

function baseYaml(): string {
  return (
    [
      'api:',
      '  name: Acme API',
      '  spec: ./openapi-new.yaml',
      '  reference_url: ./openapi-old.yaml',
      'consumers:',
      '  - repo: https://github.com/acme/web.git',
      '    branch: main',
      '    language: typescript',
      'security:',
      '  github_token: "' + TOKEN_PLACEHOLDER + '"',
      'rules:',
      '  auto_pr: false',
    ].join('\n') + '\n'
  );
}

function addedConsumer(overrides: Partial<DiscoveredConsumer> = {}): DiscoveredConsumer {
  return {
    repo: 'https://github.com/acme/admin.git',
    branch: 'develop',
    language: 'python',
    platform: 'github',
    ...overrides,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

describe('mergeDiscoveredConsumers', () => {
  it('adds a new consumer while preserving existing entries, other keys and the token placeholder', () => {
    const result = mergeDiscoveredConsumers(baseYaml(), [addedConsumer()]);

    expect(result.added).toEqual([addedConsumer()]);
    expect(result.existing).toEqual([]);
    expect(result.yaml).toContain(TOKEN_PLACEHOLDER);
    expect(result.yaml.endsWith('\n')).toBe(true);

    const document = asRecord(load(result.yaml));
    const consumers = document.consumers as Array<Record<string, unknown>>;
    expect(consumers).toEqual([
      { repo: 'https://github.com/acme/web.git', branch: 'main', language: 'typescript' },
      {
        repo: 'https://github.com/acme/admin.git',
        branch: 'develop',
        language: 'python',
        platform: 'github',
      },
    ]);
    expect(asRecord(document.api).name).toBe('Acme API');
    expect(asRecord(document.rules).auto_pr).toBe(false);
    expect(asRecord(document.security).github_token).toBe(TOKEN_PLACEHOLDER);
    expect(validateConfig(document)).toMatchObject({ ok: true });
  });

  it('matches existing consumers across URL forms and letter case', () => {
    const yaml =
      [
        'api:',
        '  name: Acme API',
        '  spec: ./spec.yaml',
        '  reference_url: https://example.com/old.json',
        'consumers:',
        '  - repo: git@github.com:Acme/Web.git',
        '    branch: main',
        '    language: typescript',
      ].join('\n') + '\n';

    const result = mergeDiscoveredConsumers(yaml, [
      addedConsumer({ repo: 'https://github.com/acme/web.git' }),
      addedConsumer({ repo: 'https://github.com/ACME/WEB/' }),
    ]);

    expect(result.added).toEqual([]);
    expect(result.existing).toEqual([
      'https://github.com/acme/web.git',
      'https://github.com/ACME/WEB/',
    ]);
    const document = asRecord(load(result.yaml));
    expect(document.consumers as unknown[]).toHaveLength(1);
  });

  it('deduplicates entries within the same batch', () => {
    const yaml =
      [
        'api:',
        '  name: Acme API',
        '  spec: ./spec.yaml',
        '  reference_url: https://example.com/old.json',
        'consumers: []',
      ].join('\n') + '\n';
    const first = addedConsumer();
    const duplicate = addedConsumer({ repo: 'https://github.com/Acme/Admin' });

    const result = mergeDiscoveredConsumers(yaml, [first, duplicate]);

    expect(result.added).toEqual([first]);
    expect(result.existing).toEqual([duplicate.repo]);
    const document = asRecord(load(result.yaml));
    expect(document.consumers as unknown[]).toHaveLength(1);
  });

  it('creates the consumers list when the config has none', () => {
    const yaml =
      [
        'api:',
        '  name: Acme API',
        '  spec: ./spec.yaml',
        '  reference_url: https://example.com/old.json',
      ].join('\n') + '\n';

    const result = mergeDiscoveredConsumers(yaml, [addedConsumer({ platform: undefined })]);

    const document = asRecord(load(result.yaml));
    expect(document.consumers).toEqual([
      { repo: 'https://github.com/acme/admin.git', branch: 'develop', language: 'python' },
    ]);
    expect(validateConfig(document)).toMatchObject({ ok: true });
  });

  it('is idempotent when merged again', () => {
    const first = mergeDiscoveredConsumers(baseYaml(), [addedConsumer()]);
    const second = mergeDiscoveredConsumers(first.yaml, [addedConsumer()]);

    expect(second.added).toEqual([]);
    expect(second.existing).toEqual([addedConsumer().repo]);
    expect(second.yaml).toBe(first.yaml);
  });

  it('tolerates malformed existing consumer entries', () => {
    const yaml = ['consumers:', '  - just-a-string', '  - branch: main'].join('\n') + '\n';

    const result = mergeDiscoveredConsumers(yaml, [addedConsumer()]);

    expect(result.added).toHaveLength(1);
    const document = asRecord(load(result.yaml));
    expect(document.consumers as unknown[]).toHaveLength(3);
  });

  it('rejects a document it cannot parse', () => {
    expect(() => mergeDiscoveredConsumers('consumers: [unclosed', [addedConsumer()])).toThrow(
      /Could not parse ripplefix\.yaml/,
    );
  });

  it('rejects a document that is not a mapping', () => {
    expect(() => mergeDiscoveredConsumers('- one\n- two\n', [addedConsumer()])).toThrow(
      /not a YAML mapping/,
    );
    expect(() => mergeDiscoveredConsumers('', [addedConsumer()])).toThrow(/not a YAML mapping/);
  });

  it('rejects a consumers field that is not a list', () => {
    const yaml = ['consumers:', '  repo: https://github.com/acme/web.git'].join('\n') + '\n';
    expect(() => mergeDiscoveredConsumers(yaml, [addedConsumer()])).toThrow(
      /consumers must be a list/,
    );
  });
});
