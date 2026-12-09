import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import express from 'express';

import { webhookRateLimiter } from '../rate-limit';

describe('webhook rate limiter', () => {
  let server: Server;
  let port: number;

  beforeAll(() => {
    const app = express();
    app.get('/ping', webhookRateLimiter, (_req, res) => {
      res.json({ ok: true });
    });
    server = app.listen(0);
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('allows ten requests a minute and blocks the next one', async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      const response = await fetch(`http://127.0.0.1:${port}/ping`);
      statuses.push(response.status);
    }

    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
  });
});
