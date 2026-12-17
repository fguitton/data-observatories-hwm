import { Operation, OperationRequest } from '@ove/facility-api';
import type { z } from 'zod';

import { post } from './api';
import { KIND_LABEL, titleCase } from './format';

export type OperationT = z.infer<typeof Operation>;
export type OperationRequestT = z.input<typeof OperationRequest>;
export type OpStatus = OperationT['status'];
export type StepT = OperationT['steps'][number];

export const TERMINAL: ReadonlySet<OpStatus> = new Set(['succeeded', 'failed', 'cancelled', 'deadline_exceeded']);
export const isTerminal = (s: OpStatus) => TERMINAL.has(s);

export const STATUS_LABEL: Record<OpStatus, string> = {
  preview: 'Preview',
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  deadline_exceeded: 'Did not finish in time'
};

export const STEP_GLYPH: Record<StepT['status'], string> = { pending: '…', passed: '✓', failed: '✕', skipped: '–' };

export const stepText = (s: StepT) => `${titleCase(s.name)}: ${s.status}${s.detail ? ` (${s.detail})` : ''}`;

/** One sentence for the live region, e.g. "Running. 1 of 3 steps passed; next: node connected." */
export function progressText(op: Pick<OperationT, 'status' | 'steps' | 'error'>): string {
  const passed = op.steps.filter((s) => s.status === 'passed').length;
  const failed = op.steps.find((s) => s.status === 'failed');
  const next = op.steps.find((s) => s.status === 'pending');
  const head = STATUS_LABEL[op.status];
  const count = op.steps.length ? ` ${passed} of ${op.steps.length} steps passed.` : '';
  if (op.status === 'failed' || op.status === 'deadline_exceeded') {
    const why = failed ? ` Failed at ${titleCase(failed.name).toLowerCase()}${failed.detail ? `: ${failed.detail}` : ''}.` : '';
    return `${head}.${count}${why}${op.error ? ` ${op.error.message}` : ''}`;
  }
  if (!isTerminal(op.status) && next) return `${head}.${count} Next: ${titleCase(next.name).toLowerCase()}.`;
  return `${head}.${count}`;
}

export const kindLabel = (kind: string, params?: Record<string, unknown> | null) => {
  const base = KIND_LABEL[kind] ?? titleCase(kind);
  const p = params?.power;
  return typeof p === 'string' ? `${base} ${p}` : base;
};

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type OperationDraft = DistOmit<OperationRequestT, 'idempotency_key' | 'reason' | 'preview'>;

/**
 * Builds and validates the request body. The same body and idempotency key go to the preview and the real call;
 * only `preview` and `reason` differ (the reason is not known until the person has seen the preview).
 */
export function buildRequest(draft: OperationDraft, key: string, reason: string, preview: boolean) {
  return OperationRequest.parse({ ...draft, idempotency_key: key, reason, preview });
}

/** The placeholder reason sent with the preview, which executes nothing. */
export const PREVIEW_REASON = 'Preview for confirmation';

export const previewOperation = (draft: OperationDraft, key: string) =>
  post('/operations', buildRequest(draft, key, PREVIEW_REASON, true), Operation);

export const runOperation = (draft: OperationDraft, key: string, reason: string) =>
  post('/operations', buildRequest(draft, key, reason.trim(), false), Operation);

export const newIdempotencyKey = () => crypto.randomUUID();
