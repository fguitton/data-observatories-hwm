import type { AllowedActions, Me, OperationKind, Role } from '@ove/facility-api';
import type { z } from 'zod';

export type MeT = z.infer<typeof Me>;
export type AllowedT = z.infer<typeof AllowedActions>;
export type Kind = z.infer<typeof OperationKind>;
export type RoleT = z.infer<typeof Role>;

/**
 * Operation kinds the person may run on a target. `GET /me/allowed-actions` lists kinds per target; a target may be
 * listed directly (an output, node or panel) or through its wall, room or site, so callers pass every ID that encloses
 * the target, most specific first. Authority is the union.
 */
export function allowedKinds(allowed: AllowedT | undefined, ids: (string | null | undefined)[]): Set<Kind> {
  const out = new Set<Kind>();
  if (!allowed) return out;
  const set = new Set(ids.filter(Boolean) as string[]);
  for (const a of allowed) if (set.has(a.target)) for (const k of a.kinds) out.add(k);
  return out;
}

export function canHold(allowed: AllowedT | undefined, ids: (string | null | undefined)[]): boolean {
  if (!allowed) return false;
  const set = new Set(ids.filter(Boolean) as string[]);
  return allowed.some((a) => set.has(a.target) && a.holds);
}

/** True when any grant (still valid at `now`) has one of the roles. Administrator includes every role. */
export function hasRole(me: MeT | undefined | null, roles: RoleT[], now = Date.now()): boolean {
  if (!me) return false;
  return me.grants.some(
    (g) => (roles.includes(g.role) || g.role === 'administrator') && (!g.expires_at || Date.parse(g.expires_at) > now)
  );
}

export function scopeLabel(scope: { kind: string; id: string | null }): string {
  if (scope.kind === 'all') return 'All sites';
  return `${scope.kind.charAt(0).toUpperCase()}${scope.kind.slice(1)} ${scope.id ?? ''}`.trim();
}

/** Only same-site paths are followed after sign-in. */
export const safeRedirect = (r: unknown): string =>
  typeof r === 'string' && r.startsWith('/') && !r.startsWith('//') && !r.startsWith('/\\') && !r.startsWith('/sign-in') ? r : '/';
