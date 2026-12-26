import axios, { type AxiosInstance, type AxiosError } from 'axios';

import { type AuditLogger } from '../audit/logger';

import {
  BaseConnector,
  type ConnectorConfig,
  type ConnectorRequest,
  type ConnectorResponse,
} from './base';

/** Statuses worth retrying: the server is busy or temporarily broken. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * HTTP transport with retry and audit.
 *
 * Transient failures (network errors, 429, 5xx) are retried up to
 * `config.retries` times and every attempt is written to the audit trail.
 * A 4xx is not transient: it is handed back to the caller with its status
 * so the caller can report the real problem.
 */
export class RESTConnector extends BaseConnector {
  private readonly client: AxiosInstance;

  constructor(config: ConnectorConfig, audit?: AuditLogger) {
    super(config, audit);
    this.client = axios.create({
      timeout: config.timeout,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Ripplefix/1.0' },
    });
  }

  request(req: ConnectorRequest): Promise<ConnectorResponse> {
    return this.executeWithRetries(() => this.perform(req), `REST ${req.method} ${req.url}`);
  }

  /** Fetch a document as raw text - YAML, JSON or GraphQL SDL. */
  async getText(url: string, options?: { timeout?: number }): Promise<string> {
    const response = await this.executeWithRetries(
      () =>
        this.perform({
          method: 'GET',
          url,
          timeout: options?.timeout,
          responseType: 'text',
        }),
      `GET ${url}`,
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} while fetching ${url}`);
    }
    return typeof response.body === 'string' ? response.body : JSON.stringify(response.body);
  }

  /** Fetch a document, letting the transport parse JSON when JSON is served. */
  async getDocument(url: string, options?: { timeout?: number }): Promise<unknown> {
    const response = await this.executeWithRetries(
      () => this.perform({ method: 'GET', url, timeout: options?.timeout }),
      `GET ${url}`,
    );
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} while fetching ${url}`);
    }
    return response.body;
  }

  private async perform(req: ConnectorRequest): Promise<ConnectorResponse> {
    const startTime = Date.now();
    try {
      const response = await this.client.request({
        method: req.method,
        url: req.url,
        headers: req.headers,
        data: req.body,
        timeout: req.timeout ?? this.config.timeout,
        ...(req.responseType ? { responseType: req.responseType } : {}),
      });
      return {
        status: response.status,
        headers: response.headers as Record<string, string>,
        body: response.data as unknown,
        duration: Date.now() - startTime,
      };
    } catch (error) {
      const axiosError = error as AxiosError;
      if (!axiosError.response) {
        // Network-level failure: transient, let the retry loop handle it.
        throw error;
      }
      const status = axiosError.response.status;
      if (isRetryableStatus(status)) {
        throw new Error(`HTTP ${status} from ${req.url}`);
      }
      return {
        status,
        headers: axiosError.response.headers as Record<string, string>,
        body: axiosError.response.data,
        duration: Date.now() - startTime,
      };
    }
  }
}
