import type { Server } from 'node:http';

import express from 'express';

import { router as dashboardRouter } from './dashboard/api';
import { logger } from './logger';
import { metricsContent } from './metrics';
import { RipplefixDatabase } from './state/database';
import { getVersion } from './version';
import { setupWebhookRoutes } from './webhook/handler';

/**
 * Express app exposing liveness (/health), readiness (/ready), Prometheus
 * metrics (/metrics) and the verified webhook receiver (/webhook).
 */
export function createApp(): express.Express {
  const app = express();

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', version: getVersion() });
  });

  app.get('/ready', (_req, res) => {
    let ready = true;
    try {
      RipplefixDatabase.getInstance().getLatestScan();
    } catch {
      ready = false;
    }
    if (!ready) {
      res.status(503).json({ status: 'not_ready' });
      return;
    }
    res.json({ status: 'ready' });
  });

  app.get('/metrics', async (_req, res) => {
    res.type('text/plain; version=0.0.4');
    const content = await metricsContent();
    res.send(content);
  });

  setupWebhookRoutes(app);

  // Dashboard/API surface: audit, workflows (approve/reject), metrics, policies.
  app.use('/api', dashboardRouter);

  return app;
}

export function startHealthServer(port = Number(process.env.HEALTH_PORT ?? '8080')): Server {
  const app = createApp();
  const server = app.listen(port, () => {
    logger.info({ port }, 'Ripplefix health server listening');
  });
  return server;
}
