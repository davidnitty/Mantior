import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

const mockRun = jest.fn<() => Promise<unknown>>(() => Promise.resolve(undefined));

jest.mock('../../orchestrator', () => ({
  Orchestrator: jest.fn(() => ({ run: mockRun })),
}));

const SECRET = 'webhook-secret';

function sign(payload: string): string {
  const digest = crypto.createHmac('sha256', SECRET).update(payload, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

describe('webhook routes', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    // The handler reads the secret when it is loaded.
    process.env.GITHUB_WEBHOOK_SECRET = SECRET;
    const express = (await import('express')).default;
    const { setupWebhookRoutes } = await import('../handler');

    const app = express();
    setupWebhookRoutes(app);
    server = app.listen(0);
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    delete process.env.GITHUB_WEBHOOK_SECRET;
  });

  async function post(
    payload: unknown,
    event: string,
    signature?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const body = JSON.stringify(payload);
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': event,
        'X-GitHub-Delivery': 'delivery-1',
        ...(signature === undefined ? {} : { 'X-Hub-Signature-256': signature }),
      },
      body,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  it('accepts a signed webhook', async () => {
    const payload = { zen: 'Keep it logically awesome' };
    const body = JSON.stringify(payload);

    const { status, body: responseBody } = await post(payload, 'ping', sign(body));

    expect(status).toBe(200);
    expect(responseBody).toMatchObject({ status: 'ok', event: 'ping' });
  });

  it('rejects an unsigned webhook', async () => {
    const { status } = await post({ zen: 'nope' }, 'ping');

    expect(status).toBe(403);
  });

  it('rejects a webhook with a wrong signature', async () => {
    const { status } = await post({ zen: 'nope' }, 'ping', 'sha256=deadbeef');

    expect(status).toBe(403);
  });

  it('triggers a scan when a push changes an API spec', async () => {
    mockRun.mockClear();
    const payload = {
      repository: { full_name: 'acme/web' },
      ref: 'refs/heads/main',
      commits: [{ added: ['specs/api-v2.yaml'], modified: [] }],
    };

    const { status } = await post(payload, 'push', sign(JSON.stringify(payload)));
    expect(status).toBe(200);

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockRun).toHaveBeenCalled();
  });

  it('ignores a push that touches no spec', async () => {
    mockRun.mockClear();
    const payload = {
      repository: { full_name: 'acme/web' },
      ref: 'refs/heads/main',
      commits: [{ added: ['src/index.ts'], modified: ['src/app.ts'] }],
    };

    const { status } = await post(payload, 'push', sign(JSON.stringify(payload)));
    expect(status).toBe(200);

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('triggers a scan when a merged pull request changed a spec', async () => {
    mockRun.mockClear();
    const payload = {
      action: 'closed',
      repository: { full_name: 'acme/web' },
      pull_request: { number: 7, merged: true, files: [{ filename: 'specs/api.yaml' }] },
    };

    const { status } = await post(payload, 'pull_request', sign(JSON.stringify(payload)));
    expect(status).toBe(200);

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockRun).toHaveBeenCalled();
  });

  it('ignores a merged pull request that touched no spec', async () => {
    mockRun.mockClear();
    const payload = {
      action: 'closed',
      repository: { full_name: 'acme/web' },
      pull_request: { number: 8, merged: true, files: [{ filename: 'README.md' }] },
    };

    await post(payload, 'pull_request', sign(JSON.stringify(payload)));

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('answers the ping endpoint', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/webhook/ping`);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.config).toMatchObject({ hasSecret: true });
  });
});
