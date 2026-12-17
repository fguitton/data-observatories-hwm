import type { Grant } from '@ove/facility-api';
import type { z } from 'zod';

type GrantT = z.infer<typeof Grant>;

export const UNUSED_AFTER_DAYS = 90;
export const EXPIRY_WARNING_DAYS = 7;
const DAY = 86_400_000;

export interface ReviewRow {
  grant: GrantT;
  /** Not used for 90 days (or never, and created more than 90 days ago). */
  unused: boolean;
  expiringSoon: boolean;
  expired: boolean;
}

/** The term review list: every grant, least recently used first (never used before any use), then oldest grant. */
export function termReview(grants: GrantT[], now: number = Date.now()): ReviewRow[] {
  const lastUse = (g: GrantT) => (g.last_used ? Date.parse(g.last_used) : -Infinity);
  return grants
    .map((g) => {
      const ref = g.last_used ?? g.created_at;
      const exp = g.expires_at ? Date.parse(g.expires_at) : null;
      return {
        grant: g,
        unused: now - Date.parse(ref) > UNUSED_AFTER_DAYS * DAY,
        expired: exp !== null && exp <= now,
        expiringSoon: exp !== null && exp > now && exp - now <= EXPIRY_WARNING_DAYS * DAY
      };
    })
    .sort((a, b) => lastUse(a.grant) - lastUse(b.grant) || Date.parse(a.grant.created_at) - Date.parse(b.grant.created_at));
}
