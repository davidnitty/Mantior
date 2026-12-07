import { readFileSync } from 'node:fs';

import axios from 'axios';
import { load as loadYaml } from 'js-yaml';

import { AuditLogger } from '../audit/logger';

export interface APISpec {
  id: string;
  name: string;
  version: string;
  content: Record<string, unknown>;
  path: string;
  lastUpdated: Date;
  consumers: string[];
}

export interface EndpointInfo {
  path: string;
  method: string;
  summary: string;
  parameters: unknown[];
  responses: Record<string, unknown>;
  /** Request body definition, when the operation declares one. */
  requestBody?: Record<string, unknown>;
}

export interface DiffResult {
  added: string[];
  removed: string[];
  changed: string[];
}

/** In-memory knowledge store for API specs (loaded from JSON or YAML files). */
export class SpecRepository {
  private readonly specs = new Map<string, APISpec>();
  private readonly audit: AuditLogger;

  constructor(audit = new AuditLogger()) {
    this.audit = audit;
  }

  /**
   * Load a spec from a local file, an http(s) URL, or an already-parsed
   * document. A Mantior config may point the new spec at any of the three,
   * so the fixer needs the same flexibility the diff engine has.
   */
  async loadSpecSource(source: string | Record<string, unknown>): Promise<APISpec> {
    if (typeof source !== 'string') {
      return this.storeSpec(source, '');
    }
    if (/^https?:\/\//i.test(source)) {
      const response = await axios.get<string>(source, { responseType: 'text' });
      return this.storeSpec(loadYaml(response.data) as Record<string, unknown>, source);
    }
    return this.loadSpec(source);
  }

  loadSpec(path: string): APISpec {
    const content = loadYaml(readFileSync(path, 'utf8')) as Record<string, unknown>;
    return this.storeSpec(content, path);
  }

  private storeSpec(content: Record<string, unknown>, path: string): APISpec {
    const info = asRecord(content.info);
    const title = typeof info.title === 'string' ? info.title : 'Unnamed API';
    const version = typeof info.version === 'string' ? info.version : '1.0.0';
    // Key by title:version so distinct versions of the same API don't collide.
    const id = `${title}:${version}`;
    const spec: APISpec = {
      id,
      name: title,
      version,
      content,
      path,
      lastUpdated: new Date(),
      consumers: [],
    };
    this.specs.set(spec.id, spec);
    this.audit.logAction({
      action: 'spec_loaded',
      metadata: { specId: spec.id, version: spec.version, path },
    });
    return spec;
  }

  getEndpoints(specId: string): EndpointInfo[] {
    const spec = this.specs.get(specId);
    if (!spec) {
      return [];
    }
    const endpoints: EndpointInfo[] = [];
    const paths = asRecord(spec.content.paths);
    for (const [path, methods] of Object.entries(paths)) {
      for (const [method, details] of Object.entries(asRecord(methods))) {
        const detail = asRecord(details);
        endpoints.push({
          path,
          method: method.toUpperCase(),
          summary: typeof detail.summary === 'string' ? detail.summary : '',
          parameters: Array.isArray(detail.parameters) ? detail.parameters : [],
          responses: asRecord(detail.responses),
          requestBody: asRecord(detail.requestBody),
        });
      }
    }
    return endpoints;
  }

  findSpec(name: string): APISpec | null {
    for (const spec of this.specs.values()) {
      if (spec.name === name) {
        return spec;
      }
    }
    return null;
  }

  compareSpecs(oldSpecId: string, newSpecId: string): DiffResult {
    const oldSpec = this.specs.get(oldSpecId);
    const newSpec = this.specs.get(newSpecId);
    if (!oldSpec || !newSpec) {
      throw new Error('Spec not found');
    }
    const changes: DiffResult = { added: [], removed: [], changed: [] };
    const oldPaths = new Set(this.getEndpoints(oldSpecId).map(e => `${e.method}:${e.path}`));
    const newPaths = new Set(this.getEndpoints(newSpecId).map(e => `${e.method}:${e.path}`));
    for (const path of oldPaths) {
      if (!newPaths.has(path)) {
        changes.removed.push(path);
      }
    }
    for (const path of newPaths) {
      if (!oldPaths.has(path)) {
        changes.added.push(path);
      }
    }
    return changes;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
