import type { ConnectorConfig } from './base';
import { RESTConnector } from './rest';

const SPEC_CONNECTOR_CONFIG: ConnectorConfig = {
  name: 'spec',
  type: 'rest',
  timeout: 30_000,
  retries: 3,
};

let connector: RESTConnector | undefined;

/**
 * The connector every outbound spec fetch goes through: transient failures
 * are retried and every attempt lands in the audit trail. Created lazily so
 * that importing this module never touches the database.
 */
export function specConnector(): RESTConnector {
  if (!connector) {
    connector = new RESTConnector(SPEC_CONNECTOR_CONFIG);
  }
  return connector;
}

/** Fetch a remote spec as text - YAML, JSON or GraphQL SDL. */
export function fetchSpecText(url: string): Promise<string> {
  return specConnector().getText(url);
}

/** Fetch a remote spec, parsed as JSON when the server serves JSON. */
export function fetchSpecDocument(url: string): Promise<unknown> {
  return specConnector().getDocument(url);
}
