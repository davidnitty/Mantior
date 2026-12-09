import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, describe, expect, it } from '@jest/globals';

import { createApp } from '../../health-server';

describe('dashboard api', () => {
  const servers: Server[] = [];

  afterAll(async () => {
    await Promise.all(
      servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))),
    );
  });

  async function get(path: string): Promise<{ status: number; body: unknown }> {
    const app = createApp();
    const server = app.listen(0);
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.json() };
  }

  async function getText(path: string): Promise<{ status: number; body: string }> {
    const app = createApp();
    const server = app.listen(0);
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: response.status, body: await response.text() };
  }

  async function post(path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const app = createApp();
    const server = app.listen(0);
    servers.push(server);
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, body: await response.json() };
  }

  it('serves the policies endpoint', async () => {
    const { status, body } = await get('/api/policies');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('serves the workflows endpoint', async () => {
    const { status, body } = await get('/api/workflows');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('serves the approvals endpoint', async () => {
    const { status, body } = await get('/api/approvals');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('serves the autonomy decisions endpoint', async () => {
    const { status, body } = await get('/api/autonomy?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('returns 404 for an unknown approval request', async () => {
    const { status } = await get('/api/approvals/does-not-exist');
    expect(status).toBe(404);
  });

  it('serves the audit endpoint', async () => {
    const { status, body } = await get('/api/audit?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('exports the audit trail as json', async () => {
    const { status, body } = await getText('/api/audit/export');
    expect(status).toBe(200);
    expect(() => JSON.parse(body)).not.toThrow();
  });

  it('exports the audit trail as csv', async () => {
    const { status, body } = await getText('/api/audit/export?format=csv');
    expect(status).toBe(200);
    expect(typeof body).toBe('string');
  });

  it('serves the metrics exposition', async () => {
    const { status, body } = await getText('/api/metrics');
    expect(status).toBe(200);
    expect(body).toContain('mantior_errors_total');
  });

  it('serves the approval history', async () => {
    const { status, body } = await get('/api/approvals/history?limit=5');
    expect(status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
  });

  it('returns 404 for an unknown workflow', async () => {
    const { status } = await get('/api/workflows/does-not-exist');
    expect(status).toBe(404);
  });

  it('wants a step id before a workflow can be approved', async () => {
    const { status } = await post('/api/workflows/does-not-exist/approve');
    expect(status).toBe(400);
  });

  it('wants a step id before a workflow can be rejected', async () => {
    const { status } = await post('/api/workflows/does-not-exist/reject');
    expect(status).toBe(400);
  });

  it('wants an approver before an approval can be granted', async () => {
    const { status } = await post('/api/approvals/does-not-exist/approve');
    expect(status).toBe(400);
  });

  it('wants an approver and a reason before an approval can be rejected', async () => {
    const { status } = await post('/api/approvals/does-not-exist/reject', { approver: 'alice' });
    expect(status).toBe(400);
  });
});
