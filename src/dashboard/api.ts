import express, { type Request } from 'express';

import { AuditLogger } from '../audit/logger';
import { metricsContent } from '../metrics';
import { metrics } from '../monitoring/metrics';
import { workflowEngine } from '../orchestration/workflow';
import { PolicyEngine } from '../policy/engine';
import { approvalManager } from '../safety/approvals';
import { DEFAULT_RATE_LIMITS, RateLimiter } from '../safety/rate-limit';
import { RipplefixDatabase } from '../state/database';

const router = express.Router();

// The dashboard's own routes read a JSON body (an approver, a step id), so
// the router parses it. Without this every approval request looked empty.
router.use(express.json());

/**
 * Approval actions are capped per approver: a runaway client cannot approve
 * or reject the whole queue in one burst.
 */
const approvalRateLimiter = new RateLimiter();

function queryString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function queryInt(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(queryString(value) ?? '', 10);
  return Number.isInteger(parsed) ? parsed : fallback;
}

interface AuthenticatedRequest extends Request {
  user?: { id?: string };
}

// ──────────────────────────────────────────────
// GET /api/audit
// ──────────────────────────────────────────────

router.get('/audit', (req, res) => {
  const audit = new AuditLogger();
  try {
    const results = audit.search({
      action: queryString(req.query.action),
      userId: queryString(req.query.userId),
      startDate: queryString(req.query.startDate),
      endDate: queryString(req.query.endDate),
      limit: queryInt(req.query.limit, 100),
      offset: queryInt(req.query.offset, 0),
    });
    res.json(results);
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/audit/export
// ──────────────────────────────────────────────

router.get('/audit/export', (req, res) => {
  const audit = new AuditLogger();
  try {
    const format = queryString(req.query.format) === 'csv' ? 'csv' : 'json';
    const data = audit.export({
      format,
      startDate: queryString(req.query.startDate),
      endDate: queryString(req.query.endDate),
    });
    res.setHeader('Content-Type', format === 'csv' ? 'text/csv' : 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=audit.${format}`);
    res.send(data);
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/workflows
// ──────────────────────────────────────────────

router.get('/workflows', (_req, res) => {
  try {
    res.json(workflowEngine.listWorkflows());
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/workflows/:id
// ──────────────────────────────────────────────

router.get('/workflows/:id', (req, res) => {
  try {
    const status = workflowEngine.getStatus(req.params.id);
    if (!status) {
      res.status(404).json({ error: 'Workflow not found' });
      return;
    }
    res.json(status);
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// POST /api/workflows/:id/approve | reject
// ──────────────────────────────────────────────

router.post('/workflows/:id/approve', (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const stepId = typeof body?.stepId === 'string' ? body.stepId : undefined;
  if (!stepId) {
    res.status(400).json({ error: 'stepId is required' });
    return;
  }
  try {
    const user = (req as AuthenticatedRequest).user;
    workflowEngine.approve(req.params.id, stepId, user?.id ?? 'unknown');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

router.post('/workflows/:id/reject', (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const stepId = typeof body?.stepId === 'string' ? body.stepId : undefined;
  if (!stepId) {
    res.status(400).json({ error: 'stepId is required' });
    return;
  }
  try {
    const user = (req as AuthenticatedRequest).user;
    workflowEngine.reject(req.params.id, stepId, user?.id ?? 'unknown');
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/metrics (shared registry, incl. default metrics)
// ──────────────────────────────────────────────

router.get('/metrics', async (_req, res) => {
  try {
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.end(await metricsContent());
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/policies
// ──────────────────────────────────────────────

router.get('/policies', (_req, res) => {
  try {
    const engine = new PolicyEngine();
    res.json(engine.getPolicies());
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/approvals
// ──────────────────────────────────────────────

router.get('/approvals', (_req, res) => {
  try {
    res.json(approvalManager.getPendingApprovals());
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

router.get('/approvals/history', (_req, res) => {
  try {
    res.json(approvalManager.getHistory(queryInt(_req.query.limit, 100)));
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

router.get('/approvals/:id', (req, res) => {
  try {
    const request = approvalManager.getRequest(req.params.id);
    if (!request) {
      res.status(404).json({ error: 'Approval request not found' });
      return;
    }
    res.json(request);
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// POST /api/approvals/:id/approve | reject
// ──────────────────────────────────────────────

router.post('/approvals/:id/approve', (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const approver = typeof body?.approver === 'string' ? body.approver : undefined;
  const comment = typeof body?.comment === 'string' ? body.comment : undefined;
  if (!approver) {
    res.status(400).json({ error: 'approver is required' });
    return;
  }
  if (!allowApprovalAction(approver)) {
    res.status(429).json({ error: 'Too many approval actions; try again shortly' });
    return;
  }
  try {
    approvalManager.approve(req.params.id, approver, comment);
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) });
  }
});

router.post('/approvals/:id/reject', (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  const approver = typeof body?.approver === 'string' ? body.approver : undefined;
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  if (!approver || !reason) {
    res.status(400).json({ error: 'approver and reason are required' });
    return;
  }
  if (!allowApprovalAction(approver)) {
    res.status(429).json({ error: 'Too many approval actions; try again shortly' });
    return;
  }
  try {
    approvalManager.reject(req.params.id, approver, reason);
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: errorMessage(error) });
  }
});

// ──────────────────────────────────────────────
// GET /api/autonomy
// ──────────────────────────────────────────────

router.get('/autonomy', (req, res) => {
  try {
    const limit = queryInt(req.query.limit, 50);
    res.json(RipplefixDatabase.getInstance().getRecentAutonomyLogs(limit));
  } catch (error) {
    res.status(500).json({ error: errorMessage(error) });
  }
});

export { router, metrics };

/** Whether this approver may act again right now. */
function allowApprovalAction(approver: string): boolean {
  const limit = approvalRateLimiter.allow({
    key: approver,
    action: 'approval',
    limit: DEFAULT_RATE_LIMITS.api,
  });
  return limit.allowed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
