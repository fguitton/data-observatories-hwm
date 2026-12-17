// People, roles, grants, clients and the authority check (08-users-and-access.md).
import type { z } from 'zod';
import type { AuditRecord, Client, Grant, OperationKind, Person, Role, Scope } from '@ove/facility-api';
import type { Ctx } from './context';
import type { Footprint } from './topology';
import { iso, newId } from './util';

export type PersonDoc = z.infer<typeof Person> & { _id: string };
export type GrantDoc = z.infer<typeof Grant> & { _id: string };
export type ClientDoc = z.infer<typeof Client> & { _id: string };
export type AuditDoc = z.infer<typeof AuditRecord> & { _id: string; expires_at: Date };
type RoleT = z.infer<typeof Role>;
type Kind = z.infer<typeof OperationKind>;

export const people = (ctx: Ctx) => ctx.store.collection<PersonDoc>('people');
export const grants = (ctx: Ctx) => ctx.store.collection<GrantDoc>('grants');
export const clients = (ctx: Ctx) => ctx.store.collection<ClientDoc>('clients');

/** Who is calling. A person may arrive directly (console) or through a client presenting their token (delegated). */
export type Principal =
  | { kind: 'person'; person: PersonDoc; via: 'console' | 'api' | 'delegated'; client: ClientDoc | null; connection: string | null }
  | { kind: 'client'; client: ClientDoc };

export const ROLE_KINDS: Record<RoleT, Kind[]> = {
  viewer: [],
  operator: ['identify', 'reload_output', 'restart_output', 'wake', 'reboot', 'panel_input', 'capture'],
  room_power: ['panel_power', 'room_power'],
  engineer: ['diagnostics_bundle'],
  administrator: ['wake', 'reboot', 'restart_output', 'reload_output', 'identify', 'panel_power', 'panel_input', 'room_power', 'capture', 'diagnostics_bundle']
};

/** Capabilities beyond operation kinds. */
export type Capability = 'read' | 'console' | 'holds' | 'ack_alert' | 'audit' | 'admin';
const ROLE_CAPS: Record<RoleT, Capability[]> = {
  viewer: ['read'],
  operator: ['read', 'ack_alert'],
  room_power: ['read', 'holds'],
  engineer: ['read', 'console', 'audit'],
  administrator: ['read', 'console', 'holds', 'ack_alert', 'audit', 'admin']
};

export function scopeCovers(scope: z.infer<typeof Scope>, fp: Footprint | null): boolean {
  if (scope.kind === 'all') return true;
  if (!fp) return false;
  const within = (xs: string[]) => xs.length > 0 && xs.every((x) => x === scope.id);
  if (scope.kind === 'site') return within(fp.sites);
  if (scope.kind === 'room') return within(fp.rooms);
  return within(fp.walls);
}

export async function activeGrants(ctx: Ctx, personId: string): Promise<GrantDoc[]> {
  const now = iso(ctx.clock());
  return (await grants(ctx).find({ 'subject.kind': 'person', 'subject.id': personId })).filter((g) => !g.expires_at || g.expires_at > now);
}

function personUsable(ctx: Ctx, p: PersonDoc) {
  return p.status === 'active' && (!p.expires_at || p.expires_at > iso(ctx.clock()));
}

/** The grants that allow `want` on the whole footprint; empty when not allowed. */
async function allowingGrants(ctx: Ctx, pr: Principal, fp: Footprint | null, want: { kind?: Kind; cap?: Capability }): Promise<GrantDoc[] | 'client'> {
  if (pr.kind === 'client') {
    const s = pr.client.scopes;
    if (!pr.client.active) return [];
    if (want.cap === 'read' && s.includes('facility:read')) return 'client';
    if (want.cap === 'console' && s.includes('console:read')) return 'client';
    if (want.kind && s.includes('operations:direct')) return 'client';
    return [];
  }
  // Fresh read on every call: a suspended person or removed grant takes effect at once.
  const person = await people(ctx).get(pr.person.id);
  if (!person || !personUsable(ctx, person)) return [];
  if (pr.via === 'delegated' && (!pr.client || !pr.client.active || !pr.client.scopes.includes('operations:delegated'))) return [];
  const gs = await activeGrants(ctx, person.id);
  return gs.filter((g) => scopeCovers(g.scope, fp) && (want.kind ? ROLE_KINDS[g.role].includes(want.kind) : ROLE_CAPS[g.role].includes(want.cap!)));
}

export async function can(ctx: Ctx, pr: Principal, fp: Footprint | null, want: { kind?: Kind; cap?: Capability }, touch = true): Promise<boolean> {
  const r = await allowingGrants(ctx, pr, fp, want);
  if (r === 'client') return true;
  if (r.length === 0) return false;
  if (!touch) return true;
  const now = iso(ctx.clock());
  for (const g of r) await grants(ctx).patch(g._id, { last_used: now });
  return true;
}

/** For read filtering: what the principal may read. `null` = everything. */
export async function readable(ctx: Ctx, pr: Principal): Promise<{ sites: string[]; rooms: string[]; walls: string[] } | null> {
  if (pr.kind === 'client') return pr.client.active && pr.client.scopes.includes('facility:read') ? null : { sites: [], rooms: [], walls: [] };
  const person = await people(ctx).get(pr.person.id);
  if (!person || !personUsable(ctx, person)) return { sites: [], rooms: [], walls: [] };
  const gs = await activeGrants(ctx, person.id);
  if (gs.some((g) => g.scope.kind === 'all')) return null;
  const out = { sites: [] as string[], rooms: [] as string[], walls: [] as string[] };
  for (const g of gs) {
    if (g.scope.kind === 'site') out.sites.push(g.scope.id!);
    if (g.scope.kind === 'room') out.rooms.push(g.scope.id!);
    if (g.scope.kind === 'wall') out.walls.push(g.scope.id!);
  }
  // A site grant covers its rooms and walls; a room grant covers its walls.
  const t = ctx.topo;
  if (t) {
    for (const s of out.sites) out.rooms.push(...t.roomsOfSite(s).map((r) => r.id));
    for (const r of [...out.rooms]) out.walls.push(...(t.rooms.get(r)?.walls ?? []));
  }
  return { sites: [...new Set(out.sites)], rooms: [...new Set(out.rooms)], walls: [...new Set(out.walls)] };
}

export function canRead(r: { sites: string[]; rooms: string[]; walls: string[] } | null, fp: Footprint | null): boolean {
  if (r === null) return true;
  if (!fp) return false;
  if (fp.sites.length && fp.sites.every((s) => r.sites.includes(s))) return true;
  if (fp.rooms.length && fp.rooms.every((x) => r.rooms.includes(x))) return true;
  if (fp.walls.length && fp.walls.every((x) => r.walls.includes(x))) return true;
  return false;
}

export function actorOf(pr: Principal): { audit: Pick<z.infer<typeof AuditRecord>, 'actor' | 'via' | 'via_client'>; requestedBy: { person: string | null; via: string } } {
  if (pr.kind === 'client') return { audit: { actor: { kind: 'client', id: pr.client.id }, via: 'api', via_client: pr.client.id }, requestedBy: { person: null, via: pr.client.id } };
  return {
    audit: { actor: { kind: 'person', id: pr.person.id }, via: pr.via, via_client: pr.client?.id ?? null },
    requestedBy: { person: pr.person.id, via: pr.client?.id ?? (pr.via === 'console' ? 'hwm-console' : 'api') }
  };
}

export async function audit(ctx: Ctx, pr: Principal | null, action: string, targets: string[], outcome: z.infer<typeof AuditRecord>['outcome'], extra: { reason?: string | null; operation?: string | null } = {}) {
  const id = newId('au');
  const now = ctx.clock();
  const a = pr ? actorOf(pr).audit : { actor: { kind: 'client' as const, id: 'anonymous' }, via: 'api' as const, via_client: null };
  const doc: AuditDoc = { _id: id, id, time: iso(now), ...a, action, targets, reason: extra.reason ?? null, outcome, operation: extra.operation ?? null, expires_at: new Date(now.getTime() + 730 * 86400000) };
  await ctx.store.collection<AuditDoc>('audit').insert(doc);
}
