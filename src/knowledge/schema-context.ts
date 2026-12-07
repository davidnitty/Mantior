import type { BreakingChange } from '../diff/engine';
import { logger } from '../logger';

import { asRecord, SpecRepository, type APISpec, type EndpointInfo } from './specs';

/**
 * The target API shape a consumer must migrate to.
 *
 * The LLM fixer used to describe a breaking change in prose and ask a model to
 * infer the new API from that description alone - it never saw a field name or
 * a type. This module turns the NEW spec into a narrow description of exactly
 * the endpoints and schemas the change touches, so the model reads the real
 * contract instead of guessing it.
 */
export interface SchemaContext {
  /** API name from the target spec (info.title). */
  apiName: string;
  /** Target API version (info.version). */
  apiVersion: string;
  /** Operations of the target spec that the change touches. */
  endpoints: EndpointInfo[];
  /** Component schema definitions from the target spec. */
  schemas: Record<string, unknown>;
}

/** Bound the context so one change cannot blow up the prompt. */
const MAX_ENDPOINTS = 5;
const MAX_SCHEMAS = 8;

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']);

const SCHEMA_REF_PREFIX = '#/components/schemas/';

/**
 * Loads the target spec once per run and narrows it per breaking change.
 *
 * A provider is deliberately forgiving: if the spec cannot be read the run
 * continues without schema context rather than failing the fix step.
 */
export class SchemaContextProvider {
  private readonly cache = new Map<string, SchemaContext>();

  private constructor(
    private readonly spec: APISpec,
    private readonly endpoints: EndpointInfo[],
    private readonly componentSchemas: Record<string, unknown>,
  ) {}

  /** Load the target spec. Returns undefined when it cannot be read. */
  static async create(source: string | undefined): Promise<SchemaContextProvider | undefined> {
    if (source === undefined || source.trim() === '') {
      return undefined;
    }
    try {
      const repository = new SpecRepository();
      const spec = await repository.loadSpecSource(source);
      const provider = new SchemaContextProvider(
        spec,
        repository.getEndpoints(spec.id),
        asRecord(asRecord(spec.content.components).schemas),
      );
      logger.info(
        {
          api: spec.name,
          version: spec.version,
          endpoints: provider.endpoints.length,
          schemas: Object.keys(provider.componentSchemas).length,
        },
        'Target spec loaded for LLM schema context',
      );
      return provider;
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Could not load the target spec - the LLM fixer runs without schema context',
      );
      return undefined;
    }
  }

  /** Narrow the target spec to what this change needs. */
  contextFor(change: BreakingChange, changes: BreakingChange[] = []): SchemaContext {
    const cached = this.cache.get(change.message);
    if (cached !== undefined) {
      return cached;
    }

    const targetPaths = this.targetPathsFor(change, changes);
    const endpoints = this.endpoints
      .filter(endpoint => HTTP_METHODS.has(endpoint.method))
      .filter(endpoint => targetPaths.has(normalizePath(endpoint.path)))
      .slice(0, MAX_ENDPOINTS);

    const schemaNames = new Set<string>();
    for (const endpoint of endpoints) {
      for (const name of collectSchemaRefs(endpoint.parameters)) {
        schemaNames.add(name);
      }
      for (const name of collectSchemaRefs(endpoint.responses)) {
        schemaNames.add(name);
      }
      for (const name of collectSchemaRefs(endpoint.requestBody)) {
        schemaNames.add(name);
      }
    }

    // The schema the change names, when the target spec still has that name.
    if (change.schema !== undefined && this.componentSchemas[change.schema] !== undefined) {
      schemaNames.add(change.schema);
    }
    // A renamed schema: the target name is carried in newValue.
    if (change.newValue !== undefined && this.componentSchemas[change.newValue] !== undefined) {
      schemaNames.add(change.newValue);
    }
    // A removed schema may have been renamed - follow it to its new name.
    if (change.type === 'schema_removed') {
      for (const sibling of changes) {
        if (sibling.type === 'schema_renamed' && sibling.schema === change.schema) {
          const replacement = sibling.newValue;
          if (replacement !== undefined && this.componentSchemas[replacement] !== undefined) {
            schemaNames.add(replacement);
          }
        }
      }
    }
    // The schema that carries the property the change is about. This is the
    // one that tells the model what the field became.
    for (const property of [change.newProperty, change.property]) {
      if (property === undefined) {
        continue;
      }
      const owner = this.findSchemaDefining(property);
      if (owner !== undefined) {
        schemaNames.add(owner);
      }
    }

    const schemas: Record<string, unknown> = {};
    for (const name of [...schemaNames].slice(0, MAX_SCHEMAS)) {
      const definition = this.componentSchemas[name];
      if (definition !== undefined) {
        schemas[name] = definition;
      }
    }

    const context: SchemaContext = {
      apiName: this.spec.name,
      apiVersion: this.spec.version,
      endpoints,
      schemas,
    };
    this.cache.set(change.message, context);
    return context;
  }

  /** Endpoint paths of the target spec that this change lands on. */
  private targetPathsFor(change: BreakingChange, changes: BreakingChange[]): Set<string> {
    const paths = new Set<string>();
    const add = (value: string | undefined): void => {
      if (value !== undefined && value.startsWith('/')) {
        paths.add(normalizePath(value));
      }
    };
    add(change.path);
    add(change.newValue);
    add(change.oldValue);
    // A removed endpoint may have been renamed - the replacement carries the
    // new path, which is what the consumer has to call instead.
    if (change.type === 'endpoint_removed') {
      for (const sibling of changes) {
        if (sibling.type === 'endpoint_renamed' && sibling.path === change.path) {
          add(sibling.newValue);
        }
      }
    }
    return paths;
  }

  /** The component schema that declares the given property. */
  private findSchemaDefining(property: string): string | undefined {
    for (const [name, definition] of Object.entries(this.componentSchemas)) {
      if (asRecord(asRecord(definition).properties)[property] !== undefined) {
        return name;
      }
    }
    return undefined;
  }
}

/**
 * Render the context as prompt-ready text.
 *
 * Field names, types and the required list are what a migration needs; the
 * full JSON document is not, so it is deliberately not dumped.
 */
export function renderSchemaContext(context: SchemaContext): string {
  const lines: string[] = ['API: ' + context.apiName + ' ' + context.apiVersion];

  if (context.endpoints.length > 0) {
    lines.push('Endpoints:');
    for (const endpoint of context.endpoints) {
      const summary = endpoint.summary !== '' ? ' - ' + endpoint.summary : '';
      lines.push('  ' + endpoint.method + ' ' + endpoint.path + summary);
      for (const name of collectSchemaRefs(endpoint.requestBody)) {
        lines.push('    request body schema: ' + name);
      }
      for (const name of collectSchemaRefs(endpoint.responses)) {
        lines.push('    response schema: ' + name);
      }
    }
  }

  const schemaNames = Object.keys(context.schemas);
  if (schemaNames.length > 0) {
    lines.push('Schemas:');
    for (const name of schemaNames) {
      lines.push(...renderSchemaDefinition(name, context.schemas[name]));
    }
  }

  return lines.join('\n');
}

// ──────────────────────────────────────────────
// RENDERING HELPERS
// ──────────────────────────────────────────────

function renderSchemaDefinition(name: string, definition: unknown): string[] {
  const schema = asRecord(definition);
  const lines = ['  ' + name + ':'];

  const type = typeof schema.type === 'string' ? schema.type : undefined;
  if (type !== undefined) {
    lines.push('    type: ' + type);
  }
  if (typeof schema.description === 'string') {
    lines.push('    description: ' + schema.description);
  }
  const enumValues = Array.isArray(schema.enum) ? schema.enum.map(String) : [];
  if (enumValues.length > 0) {
    lines.push('    enum: ' + enumValues.join(' | '));
  }
  const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
  if (required.length > 0) {
    lines.push('    required: ' + required.join(', '));
  }

  const properties = asRecord(schema.properties);
  for (const [property, raw] of Object.entries(properties)) {
    const field = asRecord(raw);
    const description = typeof field.description === 'string' ? ' - ' + field.description : '';
    lines.push('    ' + property + ': ' + describeFieldType(field) + description);
    // One level of nesting: enough for wrapped objects such as customer.
    const nested = asRecord(field.properties);
    for (const [child, rawChild] of Object.entries(nested)) {
      const childField = asRecord(rawChild);
      const childDescription =
        typeof childField.description === 'string' ? ' - ' + childField.description : '';
      lines.push('      ' + child + ': ' + describeFieldType(childField) + childDescription);
    }
  }

  return lines;
}

function describeFieldType(field: Record<string, unknown>): string {
  if (typeof field.type === 'string') {
    const enumValues = Array.isArray(field.enum) ? field.enum.map(String) : [];
    if (enumValues.length > 0) {
      return field.type + ' (' + enumValues.join(' | ') + ')';
    }
    return field.type;
  }
  if (typeof field.$ref === 'string') {
    return field.$ref.split('/').pop() ?? 'object';
  }
  return 'any';
}

// ──────────────────────────────────────────────
// COLLECTION HELPERS
// ──────────────────────────────────────────────

/** Every component schema referenced from a fragment of the spec. */
function collectSchemaRefs(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSchemaRefs(item, found);
    }
    return found;
  }
  if (value === null || typeof value !== 'object') {
    return found;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === '$ref' && typeof child === 'string') {
      if (child.startsWith(SCHEMA_REF_PREFIX)) {
        found.add(child.slice(SCHEMA_REF_PREFIX.length));
      }
      continue;
    }
    collectSchemaRefs(child, found);
  }
  return found;
}

function normalizePath(path: string): string {
  let trimmed = path;
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed.startsWith('/') ? trimmed : '/' + trimmed;
}
