import { AutonomyLevel, type AutonomyManager } from '../autonomy/levels';
import type { BreakingChange } from '../diff/engine';
import type { ConfidenceScore } from '../fixer/confidence';
import { logger } from '../logger';
import type { ApprovalContext, ApprovalManager } from '../safety/approvals';

import type { ChangeSeverity, PolicyAction, PolicyContext, PolicyEngine } from './engine';

/**
 * The decision layer.
 *
 * Three independent sources of truth used to judge every breaking change
 * before Mantior touches a consumer's code:
 *
 *  - `PolicyEngine`  — priority-ranked rules (severity, sensitive endpoints,
 *                        low confidence, blast radius) that can deny a change.
 *  - `AutonomyManager` — the 1–5 dial, plus per-change-type overrides and
 *                        per-level confidence thresholds.
 *  - `ApprovalManager` — the human sign-off gate for serious changes.
 *
 * They used to be evaluated independently and never agreed on anything: the
 * autonomy decision was written to the audit trail but ignored. This class
 * collapses them into one enforceable verdict.
 */

/** What Mantior is allowed to do with a given breaking change. */
export type GateAction =
  'monitor' | 'recommend' | 'simulate' | 'pr_with_approval' | 'auto_execute' | 'manual_required';

export interface GateDecision {
  change: BreakingChange;
  confidence: ConfidenceScore;
  /** Effective autonomy level for this specific change (overrides applied). */
  level: AutonomyLevel;
  action: GateAction;
  /** The fixer may modify consumer code for this change. */
  applyFix: boolean;
  /** A pull request may be opened carrying this change. */
  openPR: boolean;
  /** A human must look at this change before it is trusted. */
  requiresReview: boolean;
  reason: string;
  policyAction: PolicyAction;
  /** Set when the change was routed to the approval queue. */
  approvalRequestId?: string;
}

export interface GateContext {
  /** Repository the change would be applied to (or the API name for API-wide gating). */
  consumerRepo: string;
  /** Who initiated the run — written into the audit trail. */
  initiator: string;
  /** The run-level autonomy level. */
  autonomyLevel: AutonomyLevel;
  /** Services touched by the change — drives the blast-radius policy rule. */
  affectedServices?: string[];
  /** Deployment environment — drives the production approval rule. */
  environment?: string;
  /** When false, no approval request is recorded (preview / dry-run). */
  recordApprovals?: boolean;
}

export class PolicyGate {
  constructor(
    private readonly policy: PolicyEngine,
    private readonly autonomy: AutonomyManager,
    private readonly approvals: ApprovalManager,
  ) {}

  /**
   * Judge one breaking change. The order matters: a hard refusal from either
   * the policy engine or the autonomy manager wins over everything, because
   * "never automate this" must never be overridable by a later rule.
   */
  evaluate(
    change: BreakingChange,
    confidence: ConfidenceScore,
    context: GateContext,
  ): GateDecision {
    const severity = toPolicySeverity(change);

    const policyContext: PolicyContext = {
      changeType: change.type,
      changeMessage: change.message,
      confidenceScore: confidence.score,
      consumerRepo: context.consumerRepo,
      initiator: context.initiator,
      autonomyLevel: context.autonomyLevel,
      severity,
      affectedServices: context.affectedServices ?? [],
    };
    const policyResult = this.policy.evaluate(policyContext);
    const permissions = this.autonomy.getActionPermissions(change, confidence);

    // 1. Autonomy hard stop: change types that can never be automated.
    if (!permissions.allowed) {
      return this.manual(
        change,
        confidence,
        AutonomyLevel.OBSERVE,
        policyResult.action,
        permissions.reason ?? 'Autonomy refused to automate this change',
      );
    }

    // 2. Policy hard stop: an explicit deny or rollback.
    if (!policyResult.allowed) {
      return this.manual(
        change,
        confidence,
        permissions.level,
        policyResult.action,
        policyResult.action.message ?? policyResult.action.reason,
      );
    }

    const action = permissions.action as GateAction;
    const applyFix =
      action === 'simulate' || action === 'pr_with_approval' || action === 'auto_execute';
    const openPR = action === 'pr_with_approval' || action === 'auto_execute';
    const requiresReview = permissions.requiresApproval || policyResult.action.requiresReview;

    const approvalRequestId = requiresReview
      ? this.requestApproval(change, severity, context)
      : undefined;

    return {
      change,
      confidence,
      level: permissions.level,
      action,
      applyFix,
      openPR,
      requiresReview,
      reason: permissions.reason ?? policyResult.action.reason,
      policyAction: policyResult.action,
      approvalRequestId,
    };
  }

  /** A change nobody may automate: it is reported, never applied. */
  private manual(
    change: BreakingChange,
    confidence: ConfidenceScore,
    level: AutonomyLevel,
    policyAction: PolicyAction,
    reason: string,
  ): GateDecision {
    return {
      change,
      confidence,
      level,
      action: 'manual_required',
      applyFix: false,
      openPR: false,
      requiresReview: true,
      reason,
      policyAction,
    };
  }

  /**
   * Queue a human approval for a change that the rules flagged. Approval is a
   * *classification* here, not a blocking wait: the pull request is the review
   * artifact, and the pending request shows up on the dashboard so an
   * authorised approver can sign off.
   */
  private requestApproval(
    change: BreakingChange,
    severity: ChangeSeverity,
    context: GateContext,
  ): string | undefined {
    if (context.recordApprovals === false) {
      return undefined;
    }

    const approvalContext: ApprovalContext = {
      action: 'api_breaking_change_fix',
      resource: 'api',
      environment: context.environment ?? 'development',
      severity,
      user: context.initiator,
      changes: [change],
      estimatedImpact: change.message,
      requiredApprovals: 1,
    };

    try {
      if (!this.approvals.requiresApproval(approvalContext).requires) {
        return undefined;
      }
      return this.approvals.requestApproval(approvalContext);
    } catch (error) {
      logger.warn(
        {
          change: change.type,
          error: error instanceof Error ? error.message : String(error),
        },
        'Could not record approval request',
      );
      return undefined;
    }
  }
}

/**
 * Map a diff-engine change onto the policy severity scale. Removals are
 * treated as critical — they break every consumer at once — while other
 * breaking changes are high.
 */
export function toPolicySeverity(change: BreakingChange): ChangeSeverity {
  if (
    change.type === 'schema_removed' ||
    change.type === 'endpoint_removed' ||
    change.type === 'type_removed' ||
    change.type === 'field_removed'
  ) {
    return 'critical';
  }
  if (change.severity === 'breaking') {
    return 'high';
  }
  if (change.severity === 'risky') {
    return 'medium';
  }
  return 'low';
}
