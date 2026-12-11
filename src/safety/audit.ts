import { AuditLogger, type AuditEntry } from '../audit/logger';

/**
 * The safety layer's audit vocabulary.
 *
 * Every event the safety modules record carries one of these names. The
 * union is closed on purpose: a misspelled action is a compile error, not a
 * silently unsearchable audit entry. The names themselves are unchanged
 * from the ones the audit trail already carries, so every existing filter
 * keeps working.
 */
export type SafetyAction =
  | 'approval_requested'
  | 'approval_granted'
  | 'approval_rejected'
  | 'permission_granted'
  | 'permission_revoked'
  | 'timeout_occurred'
  | 'rate_limit_exceeded'
  | 'rollback_plan_created'
  | 'rollback_step_executed'
  | 'rollback_step_failed'
  | 'rollback_step_undone'
  | 'rollback_step_undo_failed'
  | 'rollback_completed'
  | 'dry_run_completed'
  | 'idempotency_hit'
  | 'idempotency_executed'
  | 'idempotency_failed'
  | 'input_validated'
  | 'input_validation_failed';

/** A safety event, as it is written to the audit trail. */
export interface SafetyEvent {
  /** Who caused the event. */
  userId?: string;
  /** What the event is about. */
  metadata?: Record<string, unknown>;
  /** The state before the event. */
  before?: unknown;
  /** The state after the event. */
  after?: unknown;
}

/**
 * The audit writer of the safety layer.
 *
 * It is an `AuditLogger` with one restriction: the action name must come
 * from {@link SafetyAction}. Every safety module writes through it, so the
 * safety events in the trail share one vocabulary instead of a dozen
 * hand-rolled strings.
 */
export class SafetyAuditLogger extends AuditLogger {
  /**
   * Record a safety event. The action name is checked against the safety
   * vocabulary at compile time.
   */
  override logAction(
    entry: Omit<AuditEntry, 'id' | 'timestamp'> & { action: SafetyAction },
  ): number {
    return super.logAction(entry);
  }
}

/** The shared safety audit writer. */
export const safetyAudit = new SafetyAuditLogger();
