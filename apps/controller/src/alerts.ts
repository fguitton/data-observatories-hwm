// Alert rules v1 (05-facility-api.md, Alerts), evaluated periodically; email on open.
import type { z } from 'zod';
import type { Alert, AlertRule, Severity } from '@ove/facility-api';
import type { BridgeSpec } from '@ove/spec-schema';
import { grants, people } from './access';
import { currentSpec } from './derive';
import { emitEvent } from './events';
import type { Hwm } from './hwm';
import { bridgeDocs, getNodeDoc, panelState } from './state';
import { iso } from './util';

export type AlertDoc = z.infer<typeof Alert> & { _id: string; state: 'open' | 'closed'; key: string; room: string | null; site: string | null };
type Finding = { rule: z.infer<typeof AlertRule>; severity: z.infer<typeof Severity>; target: string; text: string; room: string | null; site: string | null };

const DRIFT_UNRESOLVED_MS = 15 * 60000;
const CRASH_LOOP = 3;
const DISK_LOW_PCT = 10;
const CLOCK_OFFSET_MS = 50;
const MISSED_TRANSITION_MS = 10 * 60000;

export const alertDocs = (hwm: Hwm) => hwm.ctx.store.collection<AlertDoc>('alerts');

export async function findings(hwm: Hwm): Promise<Finding[]> {
  const ctx = hwm.ctx;
  const t = ctx.topo;
  if (!t) return [];
  const now = ctx.clock().getTime();
  const out: Finding[] = [];
  for (const n of t.nodes.values()) {
    const doc = await getNodeDoc(ctx, n.id);
    const room = t.outputsOfNode(n.id).find((o) => o.room)?.room ?? null;
    const base = { room, site: n.site };
    if (!doc.connected && doc.last_seen && now - new Date(doc.last_seen).getTime() > ctx.config.nodeOfflineAfterS * 1000) out.push({ ...base, rule: 'node_offline', severity: 'error', target: n.id, text: `node ${n.id} offline since ${doc.last_seen}` });
    const o = doc.observed;
    if (!o || !doc.connected) continue;
    if (o.disk_free_pct !== null && o.disk_free_pct < DISK_LOW_PCT) out.push({ ...base, rule: 'disk_low', severity: 'warning', target: n.id, text: `node ${n.id} disk ${o.disk_free_pct}% free` });
    if (o.clock_offset_ms !== null && Math.abs(o.clock_offset_ms) > CLOCK_OFFSET_MS) out.push({ ...base, rule: 'clock_offset', severity: 'warning', target: n.id, text: `node ${n.id} clock offset ${o.clock_offset_ms} ms` });
    for (const x of o.outputs) if ((x.crashes_24h ?? 0) >= CRASH_LOOP) out.push({ ...base, room: t.outputs.get(x.output)?.room ?? room, rule: 'output_crash_loop', severity: 'error', target: x.output, text: `${x.output} crashed ${x.crashes_24h} times in 24 h` });
  }
  for (const d of await ctx.store.collection<{ _id: string; target: string; field: string; first_seen: string }>('drift').find({})) {
    if (now - new Date(d.first_seen).getTime() <= DRIFT_UNRESOLVED_MS) continue;
    const fp = t.footprint(d.target);
    out.push({ rule: 'drift_unresolved', severity: 'warning', target: d.target, text: `${d.target} ${d.field} drifting since ${d.first_seen}`, room: fp?.rooms[0] ?? null, site: fp?.sites[0] ?? null });
  }
  for (const b of t.bridges.values()) {
    const doc = await bridgeDocs(ctx).get(b.id);
    if (!doc?.connected && doc?.last_seen && now - new Date(doc.last_seen).getTime() > ctx.config.nodeOfflineAfterS * 1000) out.push({ rule: 'bridge_offline', severity: 'error', target: b.id, text: `bridge ${b.id} offline since ${doc.last_seen}`, room: null, site: b.site });
    if (doc?.connected && doc.observed && !doc.observed.wan_ok) out.push({ rule: 'wan_down', severity: 'error', target: b.id, text: `bridge ${b.id} reports its wide-area link down`, room: null, site: b.site });
  }
  for (const p of t.panels.values()) {
    const s = await panelState(ctx, p.panel.id);
    if (s && !s.reachable && s.observed_at !== iso(new Date(0))) out.push({ rule: 'panel_unreachable', severity: 'warning', target: p.panel.id, text: `panel ${p.panel.id} unreachable`, room: p.room, site: p.site });
  }
  // Missed scheduled transition: past a transition by 10 min, panels still not at the scheduled power.
  for (const b of t.bridges.values()) {
    const spec = await currentSpec<BridgeSpec>(ctx, 'bridge', b.id);
    if (!spec) continue;
    for (const r of t.roomsOfSite(b.site)) {
      if (out.some((f) => f.rule === 'missed_power_transition' && f.target === r.id)) continue;
      const last = spec.schedule.transitions.filter((x) => x.room === r.id && new Date(x.at).getTime() <= now).at(-1);
      if (!last || now - new Date(last.at).getTime() < MISSED_TRANSITION_MS) continue;
      if (spec.panels.some((p) => p.room === r.id && p.desired.power !== 'schedule')) continue; // overridden
      const want = last.action === 'room_on' ? 'on' : 'off';
      const wrong = [];
      for (const p of spec.panels.filter((x) => x.room === r.id && !x.out_of_service)) {
        const s = await panelState(ctx, p.panel);
        if (s?.reachable && s.power !== want && !(want === 'off' && s.power === 'standby')) wrong.push(p.panel);
      }
      if (wrong.length) out.push({ rule: 'missed_power_transition', severity: 'error', target: r.id, text: `${r.id}: ${last.action} at ${last.at} not reached by ${wrong.join(', ')}`, room: r.id, site: r.site });
    }
  }
  return out;
}

export async function evaluateAlerts(hwm: Hwm) {
  const ctx = hwm.ctx;
  const col = alertDocs(hwm);
  const now = iso(ctx.clock());
  const current = await findings(hwm);
  const open = await col.find({ state: 'open' });
  const openByKey = new Map(open.map((a) => [a.key, a]));
  const seen = new Set<string>();
  for (const f of current) {
    const key = `${f.rule}|${f.target}`;
    seen.add(key);
    const existing = openByKey.get(key);
    if (existing) {
      if (existing.last_event !== f.text) {
        const a = (await col.patch(existing._id, { last_event: f.text }))!;
        ctx.bus.publish('alerts', 'alert', publicAlert(a));
      }
      continue;
    }
    const id = `al-${ctx.clock().getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const doc: AlertDoc = { _id: id, id, rule: f.rule, severity: f.severity, targets: [f.target], opened_at: now, closed_at: null, acknowledged_by: null, last_event: f.text, state: 'open', key, room: f.room, site: f.site };
    await col.put(doc);
    ctx.bus.publish('alerts', 'alert', publicAlert(doc));
    await emitEvent(ctx, { source: 'alert', level: f.severity === 'error' ? 'error' : 'warning', message: `alert opened: ${f.rule}: ${f.text}`, ...(f.room ? { room: f.room } : {}), site: f.site ?? undefined });
    await notify(hwm, doc);
  }
  for (const a of open) {
    if (seen.has(a.key)) continue;
    const closed = (await col.patch(a._id, { state: 'closed', closed_at: now }))!;
    ctx.bus.publish('alerts', 'alert', publicAlert(closed));
    await emitEvent(ctx, { source: 'alert', level: 'info', message: `alert closed: ${a.rule} on ${a.targets.join(', ')}`, ...(a.room ? { room: a.room } : {}), site: a.site ?? undefined });
  }
}

/** Email Administrators and the room's Operators (Q14 default). */
async function notify(hwm: Hwm, a: AlertDoc) {
  const ctx = hwm.ctx;
  const all = await grants(ctx).find({ 'subject.kind': 'person' });
  const ids = new Set<string>();
  for (const g of all) {
    if (g.expires_at && g.expires_at < iso(ctx.clock())) continue;
    if (g.role === 'administrator') ids.add(g.subject.id);
    if (g.role === 'operator' && (g.scope.kind === 'all' || (g.scope.kind === 'room' && g.scope.id === a.room) || (g.scope.kind === 'site' && g.scope.id === a.site))) ids.add(g.subject.id);
  }
  const to: string[] = [];
  for (const id of ids) {
    const p = await people(ctx).get(id);
    if (p?.status === 'active') to.push(p.email);
  }
  if (to.length) await ctx.mailer.send({ to, subject: `[OVE-HWM ${a.severity}] ${a.rule}: ${a.targets.join(', ')}`, text: `${a.last_event}\n\nOpened ${a.opened_at}.\n${ctx.config.consoleUrl}/alerts` });
}

export function publicAlert(a: AlertDoc): z.infer<typeof Alert> {
  return { id: a.id, rule: a.rule, severity: a.severity, targets: a.targets, opened_at: a.opened_at, closed_at: a.closed_at, acknowledged_by: a.acknowledged_by, last_event: a.last_event };
}
