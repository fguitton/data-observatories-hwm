// @ove/facility-api — shared building blocks.
// Reference draft for the implementer. Written against Zod 4; not compiled or run.
import { z } from 'zod';

export const Id = z.string().regex(/^[a-z0-9][a-z0-9-]*(\/[A-Za-z0-9-]+)?$/).max(128);
export const Time = z.iso.datetime({ offset: false });
export const Level = z.enum(['debug', 'info', 'warning', 'error', 'critical']);
export const Severity = z.enum(['info', 'warning', 'error']);

/** Opaque annotations passed through from a page's console marker, for example `vizzy-context`.
 * OVE-HWM stores and filters them; it never interprets them. */
export const Annotations = z.record(z.string().max(64), z.record(z.string().max(64), z.string().max(256)));

export const Drift = z.object({
  field: z.string(),
  desired: z.unknown(),
  observed: z.unknown(),
  first_seen: Time,
  last_seen: Time
});

export const Observed = z.object({ observed_at: Time });

export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next_cursor: z.string().nullable() });

export const ErrorCode = z.enum([
  'unauthenticated', 'forbidden', 'not_found', 'invalid', 'conflict',
  'unavailable', 'rate_limited', 'deadline_exceeded'
]);
export const ErrorBody = z.object({
  error: z.object({
    code: ErrorCode,
    message: z.string(),
    details: z.unknown().optional(),
    request_id: z.string()
  })
});

export const Position = z.object({ c: z.int().min(1), r: z.int().min(1) });
