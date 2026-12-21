import axios, { type AxiosInstance, type AxiosRequestConfig, type AxiosResponse } from 'axios';

import { logger } from '../logger';

export interface PlatformHttpOptions {
  /** The API base URL, e.g. https://gitlab.com/api/v4 */
  baseUrl: string;
  /** The access token sent as a PRIVATE-TOKEN header. */
  token?: string;
  /** The access token sent as an Authorization: Bearer header. */
  bearerToken?: string;
  /** Basic authentication, for platforms that use a username and a password. */
  auth?: { username: string; password: string };
  /** How many times a transient failure is retried. */
  retries?: number;
}

/** A platform API error, with the status code when there was one. */
export class PlatformApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PlatformApiError';
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

/**
 * A small HTTP client for platform APIs.
 *
 * Transient failures (network errors, 429, 5xx) are retried; a 4xx is
 * returned to the caller, because repeating a bad request never helps.
 */
export class PlatformHttpClient {
  private readonly http: AxiosInstance;
  private readonly retries: number;

  constructor(options: PlatformHttpOptions) {
    this.retries = options.retries ?? 3;
    this.http = axios.create({
      baseURL: options.baseUrl,
      timeout: 30_000,
      headers: {
        ...(options.bearerToken ? { Authorization: `Bearer ${options.bearerToken}` } : {}),
        ...(options.token ? { 'PRIVATE-TOKEN': options.token } : {}),
      },
      ...(options.auth ? { auth: options.auth } : {}),
    });
  }

  async request<T>(config: AxiosRequestConfig): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.retries; attempt++) {
      try {
        const response: AxiosResponse<T> = await this.http.request<T>(config);
        return response.data;
      } catch (error) {
        lastError = error;
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        const retryable = status === undefined || status === 429 || status >= 500;
        if (!retryable || attempt === this.retries) {
          break;
        }
        logger.warn({ attempt, status }, 'Platform API request failed; retrying');
        await delay(attempt * 1000);
      }
    }
    throw toPlatformError(lastError);
  }
}

/** Turn an HTTP failure into an error that says what failed. */
export function toPlatformError(error: unknown): PlatformApiError {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const message =
      (error.response?.data as { message?: string } | undefined)?.message ?? error.message;
    return new PlatformApiError(
      status === undefined ? message : `${message} (HTTP ${status})`,
      status,
    );
  }
  return new PlatformApiError(error instanceof Error ? error.message : String(error));
}

/** The HTTP status carried by a platform API failure, when there was one. */
export function platformErrorStatus(error: unknown): number | undefined {
  const candidate = error as
    { status?: unknown; statusCode?: unknown; response?: { status?: unknown } } | null | undefined;
  const status = candidate?.status ?? candidate?.statusCode ?? candidate?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Whether a platform failure is transient - a network error, a 429 or a 5xx -
 * rather than a definitive answer. Throttling and outages say nothing about
 * access; only a 4xx that is not a rate limit does.
 */
export function isTransientPlatformError(error: unknown): boolean {
  const status = platformErrorStatus(error);
  return status === undefined || status === 429 || status >= 500;
}

/** The error a platform client throws when push access could not be checked. */
export function pushAccessUnverifiable(
  platform: string,
  refPath: string,
  error: unknown,
): PlatformApiError {
  const message = error instanceof Error ? error.message : String(error);
  return new PlatformApiError(
    `Could not verify push access to ${refPath} on ${platform}: ${message}`,
    platformErrorStatus(error),
  );
}
