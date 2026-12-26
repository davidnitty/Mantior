import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import axios from 'axios';

import { AuditLogger } from '../../audit/logger';
import { RipplefixDatabase } from '../../state/database';
import { RESTConnector } from '../rest';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

describe('RESTConnector', () => {
  let testDir: string;
  let dbPath: string;
  const request = jest.fn<(config: Record<string, unknown>) => Promise<unknown>>();

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'ripplefix-rest-'));
    dbPath = join(testDir, 'test.db');
    mockedAxios.create.mockReturnValue({ request } as never);
  });

  afterEach(() => {
    RipplefixDatabase.getInstance(dbPath).close();
    rmSync(testDir, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  const connector = (retries = 3): RESTConnector =>
    new RESTConnector(
      { name: 'spec', type: 'rest', timeout: 1000, retries },
      new AuditLogger(RipplefixDatabase.getInstance(dbPath)),
    );

  it('retries a transient server error and succeeds', async () => {
    request
      .mockRejectedValueOnce({ response: { status: 503, headers: {}, data: 'busy' } })
      .mockResolvedValueOnce({ status: 200, headers: {}, data: 'spec body' });

    const text = await connector().getText('https://example.com/spec.yaml');

    expect(text).toBe('spec body');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('does not retry a client error', async () => {
    request.mockRejectedValue({ response: { status: 404, headers: {}, data: 'missing' } });

    await expect(connector().getText('https://example.com/nope.yaml')).rejects.toThrow('HTTP 404');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('audits the failure once the retries are exhausted', async () => {
    request.mockRejectedValue({ response: { status: 503, headers: {}, data: 'busy' } });

    await expect(connector(2).getText('https://example.com/spec.yaml')).rejects.toThrow('HTTP 503');

    const failures = new AuditLogger(RipplefixDatabase.getInstance(dbPath)).search({
      action: 'connector_failure',
    });
    expect(failures).toHaveLength(1);
  });

  it('returns a parsed document and the raw body as text', async () => {
    request.mockResolvedValueOnce({ status: 200, headers: {}, data: { openapi: '3.0.0' } });
    expect(await connector().getDocument('https://example.com/spec.json')).toEqual({
      openapi: '3.0.0',
    });

    request.mockResolvedValueOnce({ status: 200, headers: {}, data: 'openapi: 3.0.0' });
    expect(await connector().getText('https://example.com/spec.yaml')).toBe('openapi: 3.0.0');
  });
});
