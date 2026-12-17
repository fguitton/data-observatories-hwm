import type { AuditRecord } from '@ove/facility-api';
import type { z } from 'zod';

import { toCsv } from './csv';

export const AUDIT_CSV_HEADER = ['time', 'actor_kind', 'actor', 'via', 'via_client', 'action', 'targets', 'reason', 'outcome', 'operation', 'id'];

/** The audit rows currently on screen as CSV. Times stay ISO 8601 UTC, as the API sends them. */
export function auditCsv(rows: z.infer<typeof AuditRecord>[]): string {
  return toCsv(
    AUDIT_CSV_HEADER,
    rows.map((a) => [a.time, a.actor.kind, a.actor.id, a.via, a.via_client, a.action, a.targets.join(' '), a.reason, a.outcome, a.operation, a.id])
  );
}
