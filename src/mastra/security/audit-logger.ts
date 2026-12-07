import { createHash, randomUUID } from 'node:crypto';
import { env } from '../config/env';
import { libsqlClient } from '../storage/libsql';

export type AuditEventType =
  | 'PII_SCRUBBED'
  | 'INJECTION_BLOCKED'
  | 'UNGROUNDED_LINK_STRIPPED'
  | 'SSRF_BLOCKED'
  | 'AUTH_DENIED'
  | 'RATE_LIMITED'
  | 'HITL_SUSPENDED'
  | 'HITL_APPROVED'
  | 'HITL_BAILED'
  | 'PRICE_DRIFT_RESUSPEND';

export type AuditSeverity = 'info' | 'warn' | 'error';

export const hashUserId = (userId: string): string =>
  createHash('sha256').update(`${userId}${env.AUDIT_LOG_SALT}`).digest('hex');

/**
 * Persists a compact security event. Callers must pass non-PII details only:
 * the raw user id is salted-hashed and never stored.
 */
export const writeAuditEvent = async (event: {
  userId: string;
  runId?: string;
  eventType: AuditEventType;
  severity?: AuditSeverity;
  details?: Record<string, unknown>;
}): Promise<void> => {
  await libsqlClient.execute({
    sql: `INSERT INTO security_audit_logs (
      event_id, user_hash, run_id, event_type, severity, details_json, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    args: [
      randomUUID(),
      hashUserId(event.userId),
      event.runId ?? null,
      event.eventType,
      event.severity ?? 'info',
      JSON.stringify(event.details ?? {}),
      Date.now(),
    ],
  });
};
