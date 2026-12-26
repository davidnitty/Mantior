import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import axios from 'axios';

import {
  PlatformApiError,
  PlatformHttpClient,
  isTransientPlatformError,
  platformErrorStatus,
  pushAccessUnverifiable,
  toPlatformError,
} from '../http';

const mockRequest = jest.fn<(config: Record<string, unknown>) => Promise<{ data: unknown }>>();

jest.mock('axios', () => {
  const actual = jest.requireActual<Record<string, unknown>>('axios');
  const create = jest.fn(() => ({ request: mockRequest }));
  return { __esModule: true, ...actual, default: { ...actual, create }, create };
});

/** The mocked axios factory, to assert on how a client was built. */
const mockedCreate = axios.create as unknown as jest.Mock;

/** An axios-shaped error, the way axios reports a failed response. */
function axiosError(status: number, message = 'failed'): Error & { isAxiosError: true } {
  return Object.assign(new Error(message), {
    isAxiosError: true as const,
    response: { status, data: { message } },
  });
}

describe('PlatformHttpClient', () => {
  beforeEach(() => {
    mockRequest.mockResolvedValue({ data: { ok: true } });
  });

  it('returns the response data', async () => {
    const client = new PlatformHttpClient({ baseUrl: 'https://api.example.com' });

    expect(await client.request({ method: 'GET', url: '/thing' })).toEqual({ ok: true });
  });

  it('sends the token as a private token header', () => {
    new PlatformHttpClient({ baseUrl: 'https://api.example.com', token: 'secret-token' });

    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://api.example.com',
        headers: { 'PRIVATE-TOKEN': 'secret-token' },
      }),
    );
  });

  it('sends basic authentication when a platform needs it', () => {
    new PlatformHttpClient({
      baseUrl: 'https://api.example.com',
      auth: { username: 'ripplefix-bot', password: 'app-password' },
    });

    expect(mockedCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: { username: 'ripplefix-bot', password: 'app-password' },
      }),
    );
  });

  it('retries a server error and succeeds', async () => {
    mockRequest
      .mockRejectedValueOnce(axiosError(503, 'unavailable'))
      .mockResolvedValueOnce({ data: { ok: true } });
    const client = new PlatformHttpClient({ baseUrl: 'https://api.example.com' });

    expect(await client.request({ method: 'GET', url: '/thing' })).toEqual({ ok: true });
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });

  it('retries a rate limit', async () => {
    mockRequest
      .mockRejectedValueOnce(axiosError(429, 'slow down'))
      .mockResolvedValueOnce({ data: { ok: true } });
    const client = new PlatformHttpClient({ baseUrl: 'https://api.example.com' });

    expect(await client.request({ method: 'GET', url: '/thing' })).toEqual({ ok: true });
  });

  it('never repeats a bad request', async () => {
    mockRequest.mockRejectedValue(axiosError(404, 'not found'));
    const client = new PlatformHttpClient({ baseUrl: 'https://api.example.com' });

    await expect(client.request({ method: 'GET', url: '/thing' })).rejects.toThrow(
      'not found (HTTP 404)',
    );
    expect(mockRequest).toHaveBeenCalledTimes(1);
  });

  it('gives up after the last attempt', async () => {
    mockRequest.mockRejectedValue(axiosError(500, 'broken'));
    const client = new PlatformHttpClient({ baseUrl: 'https://api.example.com', retries: 2 });

    await expect(client.request({ method: 'GET', url: '/thing' })).rejects.toThrow(
      'broken (HTTP 500)',
    );
    expect(mockRequest).toHaveBeenCalledTimes(2);
  });
});

describe('toPlatformError', () => {
  it('keeps the status of an axios failure', () => {
    const error = toPlatformError(axiosError(422, 'invalid'));

    expect(error).toBeInstanceOf(PlatformApiError);
    expect(error.status).toBe(422);
    expect(error.message).toBe('invalid (HTTP 422)');
  });

  it('keeps the message of a failure without a status', () => {
    const error = toPlatformError(new Error('network down'));

    expect(error.status).toBeUndefined();
    expect(error.message).toBe('network down');
  });
});

describe('platform error classification', () => {
  it('reads the status of PlatformApiError, axios and plain error shapes', () => {
    expect(platformErrorStatus(new PlatformApiError('nope', 403))).toBe(403);
    expect(platformErrorStatus(Object.assign(new Error('x'), { status: 401 }))).toBe(401);
    expect(platformErrorStatus(Object.assign(new Error('x'), { response: { status: 503 } }))).toBe(
      503,
    );
    expect(platformErrorStatus(new Error('network down'))).toBeUndefined();
  });

  it('treats network errors, 429 and 5xx as transient, and other 4xx as definitive', () => {
    expect(isTransientPlatformError(new Error('network down'))).toBe(true);
    expect(isTransientPlatformError(new PlatformApiError('slow down', 429))).toBe(true);
    expect(isTransientPlatformError(new PlatformApiError('broken', 502))).toBe(true);
    expect(isTransientPlatformError(new PlatformApiError('forbidden', 403))).toBe(false);
    expect(isTransientPlatformError(new PlatformApiError('missing', 404))).toBe(false);
  });

  it('builds a clear error when push access could not be checked', () => {
    const error = pushAccessUnverifiable(
      'GitHub',
      'acme/web',
      new PlatformApiError('fetch failed', 500),
    );

    expect(error).toBeInstanceOf(PlatformApiError);
    expect(error.status).toBe(500);
    expect(error.message).toBe('Could not verify push access to acme/web on GitHub: fetch failed');
  });
});
