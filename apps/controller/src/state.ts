// Observed state from devices, drift against specs, and the contract's state objects (05-facility-api.md, State).
import type { z } from 'zod';
import type { BridgeState, Drift, NodeState, OutputState, PanelState, WallSummary } from '@ove/facility-api';
import type { BridgeObserved, BridgeSpec, NodeObserved, NodeSpec } from '@ove/spec-schema';
import type { Ctx } from './context';
import { currentSpec, loadRuntime, nodeOutputs, roomTransitions, scheduleWindow } from './derive';
import { parseIsoDuration } from './desired/schedule';
import { emitEvent } from './events';
import { iso } from './util';

type DriftT = z.infer<typeof Drift>;
export type NodeObservedDoc = { _id: string; connected: boolean; last_seen: string | null; legacy: boolean; observed: z.infer<typeof NodeObserved> | null; ack: { generation: number; fields: { field: string; status: string; reason?: string | null }[] } | null; boot_id: string | null; device_ids: Record<string, string> };
export type BridgeObservedDoc = { _id: string; site: string; connected: boolean; last_seen: string | null; observed: z.infer<typeof BridgeObserved> | null };
export type DriftDoc = { _id: string; target: string; field: string; desired: unknown; observed: unknown; first_seen: string; last_seen: string };
export type MetricDoc = { _id: string; target: string; metric: string; t: string; value: number | null; expires_at: Date };

export const nodeDocs = (ctx: Ctx) => ctx.store.collection<NodeObservedDoc>('observed_nodes');
export const bridgeDocs = (ctx: Ctx) => ctx.store.collection<BridgeObservedDoc>('observed_bridges');
const driftDocs = (ctx: Ctx) => ctx.store.collection<DriftDoc>('drift');

export async function getNodeDoc(ctx: Ctx, node: string): Promise<NodeObservedDoc> {
  return (await nodeDocs(ctx).get(node)) ?? { _id: node, connected: false, last_seen: null, legacy: false, observed: null, ack: null, boot_id: null, device_ids: {} };
}

/** Replace drift for a target with `current`, keeping `first_seen` of fields that persist. Emits drift events on change. */
async function setDrift(ctx: Ctx, target: string, current: { field: string; desired: unknown; observed: unknown }[], at: string, ref: { node?: string; output?: string; panel?: string }) {
  const col = driftDocs(ctx);
  const prev = new Map((await col.find({ target })).map((d) => [d.field, d]));
  const seen = new Set<string>();
  for (const d of current) {
    seen.add(d.field);
    const old = prev.get(d.field);
    const doc: DriftDoc = { _id: `${target}#${d.field}`, target, field: d.field, desired: d.desired, observed: d.observed, first_seen: old?.first_seen ?? at, last_seen: at };
    await col.put(doc);
    if (!old || JSON.stringify(old.observed) !== JSON.stringify(d.observed)) {
      await emitEvent(ctx, { source: 'drift', level: 'warning', message: `${target} ${d.field}: desired ${JSON.stringify(d.desired)}, observed ${JSON.stringify(d.observed)}`, ...ref });
    }
  }
  for (const [field, old] of prev) {
    if (seen.has(field)) continue;
    await col.delete(old._id);
    await emitEvent(ctx, { source: 'drift', level: 'info', message: `${target} ${field}: resolved`, ...ref });
  }
}

export async function driftOf(ctx: Ctx, target: string): Promise<DriftT[]> {
  return (await driftDocs(ctx).find({ target }, { sort: { field: 1 } })).map(({ field, desired, observed, first_seen, last_seen }) => ({ field, desired, observed, first_seen, last_seen }));
}

const METRIC_STEP_MS = 60000;
const lastMetricByCtx = new WeakMap<Ctx, Map<string, number>>();
export async function recordMetric(ctx: Ctx, target: string, metric: string, value: number | null) {
  let lastMetric = lastMetricByCtx.get(ctx);
  if (!lastMetric) lastMetricByCtx.set(ctx, (lastMetric = new Map()));
  const now = ctx.clock().getTime();
  const key = `${target}|${metric}`;
  if (now - (lastMetric.get(key) ?? 0) < METRIC_STEP_MS) return;
  lastMetric.set(key, now);
  const t = iso(new Date(now));
  await ctx.store.collection<MetricDoc>('metrics').put({ _id: `${key}|${t}`, target, metric, t, value, expires_at: new Date(now + 14 * 86400000) });
}

/** Called on each observed report from a node (or a legacy node through the bridge). */
export async function onNodeObserved(ctx: Ctx, node: string, observed: z.infer<typeof NodeObserved>, legacy = false) {
  const doc = await getNodeDoc(ctx, node);
  doc.observed = observed;
  doc.connected = true;
  doc.legacy = legacy;
  doc.last_seen = iso(ctx.clock());
  doc.boot_id = observed.boot_id;
  const spec = await currentSpec<NodeSpec>(ctx, 'node', node);
  const at = iso(ctx.clock());
  const nodeDrift: { field: string; desired: unknown; observed: unknown }[] = [];
  let outs: { output: string; url: string | null; enabled: boolean; mode: string }[] = [];
  if (spec) {
    outs = spec.outputs;
    if (!legacy && observed.image_version !== spec.image.target_version) nodeDrift.push({ field: 'image_version', desired: spec.image.target_version, observed: observed.image_version });
    if (!legacy && doc.ack && doc.ack.generation < spec.generation) nodeDrift.push({ field: 'spec.generation', desired: spec.generation, observed: doc.ack.generation });
  } else if (ctx.topo?.nodes.has(node)) {
    const { overrides, setups } = await loadRuntime(ctx);
    outs = nodeOutputs(ctx.topo, node, overrides, setups);
  }
  await setDrift(ctx, node, nodeDrift, at, { node });
  for (const o of outs) {
    const ob = observed.outputs.find((x) => x.output === o.output);
    const d: { field: string; desired: unknown; observed: unknown }[] = [];
    if (!ob || !ob.present) d.push({ field: 'present', desired: true, observed: false });
    else {
      if (!legacy && ob.mode && ob.mode !== o.mode) d.push({ field: 'mode', desired: o.mode, observed: ob.mode });
      if (o.enabled && ob.url !== null && ob.url !== o.url) d.push({ field: 'url', desired: o.url, observed: ob.url });
      if (!o.enabled && ob.running) d.push({ field: 'enabled', desired: false, observed: true });
      // Vizzy device identity: a changed deviceId on a position is drift until the node's spec changes (09-telemetry.md).
      const dev = ob.annotations['vizzy-context']?.deviceId;
      const baseKey = `${o.output}@${spec?.generation ?? 0}`;
      if (dev) {
        const base = doc.device_ids[baseKey];
        if (!base) doc.device_ids[baseKey] = dev;
        else if (base !== dev) d.push({ field: 'vizzy-context.deviceId', desired: base, observed: dev });
      }
    }
    await setDrift(ctx, o.output, d, at, { output: o.output });
  }
  await nodeDocs(ctx).put(doc);
  await recordMetric(ctx, node, 'temp_c', observed.temp_c);
  await recordMetric(ctx, node, 'cpu_pct', observed.cpu_pct);
  await recordMetric(ctx, node, 'mem_pct', observed.mem_pct);
  await recordMetric(ctx, node, 'connected', 1);
  await recordMetric(ctx, node, 'outputs_loaded', observed.outputs.filter((o) => o.loaded).length);
  await recordMetric(ctx, node, 'crashes', observed.outputs.reduce((n, o) => n + (o.crashes_24h ?? 0), 0));
  await publishNode(ctx, node);
}

export async function onNodeAck(ctx: Ctx, node: string, generation: number, fields: { field: string; status: string; reason?: string | null }[]) {
  const doc = await getNodeDoc(ctx, node);
  doc.ack = { generation, fields };
  await nodeDocs(ctx).put(doc);
  const failed = fields.filter((f) => f.status === 'failed');
  await emitEvent(ctx, {
    source: 'spec',
    level: failed.length ? 'error' : 'info',
    node,
    spec_generation: generation,
    message: failed.length ? `spec ${generation} failed: ${failed.map((f) => `${f.field} (${f.reason ?? 'no reason'})`).join(', ')}` : `spec ${generation} applied`
  });
  await publishNode(ctx, node);
}

export async function onNodeConnection(ctx: Ctx, node: string, connected: boolean) {
  const doc = await getNodeDoc(ctx, node);
  doc.connected = connected;
  doc.last_seen = iso(ctx.clock());
  await nodeDocs(ctx).put(doc);
  if (!connected) await recordMetric(ctx, node, 'connected', 0);
  await emitEvent(ctx, { source: 'spec', level: connected ? 'info' : 'warning', node, message: connected ? 'node connected' : 'node disconnected' });
  await publishNode(ctx, node);
}

export async function onBridgeObserved(ctx: Ctx, bridge: string, observed: z.infer<typeof BridgeObserved>) {
  const site = ctx.topo?.bridges.get(bridge)?.site ?? 'unknown';
  await bridgeDocs(ctx).put({ _id: bridge, site, connected: true, last_seen: iso(ctx.clock()), observed });
  const spec = await currentSpec<BridgeSpec>(ctx, 'bridge', bridge);
  const at = iso(ctx.clock());
  // Only the active bridge of a pair reports panels.
  if (observed.active && spec) {
    for (const p of observed.panels) {
      const want = spec.panels.find((x) => x.panel === p.panel);
      if (!want || want.out_of_service) continue;
      const d: { field: string; desired: unknown; observed: unknown }[] = [];
      const power = expectedPower(ctx, spec, want.room, want.desired.power);
      if (p.reachable && power && p.power !== power && !(power === 'on' && p.power === 'warming') && !(power === 'off' && (p.power === 'cooling' || p.power === 'standby')))
        d.push({ field: 'power', desired: power, observed: p.power });
      if (p.reachable && p.power === 'on' && want.desired.input && p.input && p.input !== want.desired.input) d.push({ field: 'input', desired: want.desired.input, observed: p.input });
      await setDrift(ctx, p.panel, d, at, { panel: p.panel });
      await recordMetric(ctx, p.panel, 'temp_c', p.temp_c);
    }
  }
  for (const l of observed.legacy) {
    if (l.observed) await onNodeObserved(ctx, l.node, l.observed, true);
    else {
      const doc = await getNodeDoc(ctx, l.node);
      if (doc.connected !== l.connected) {
        doc.legacy = true;
        await nodeDocs(ctx).put(doc);
        await onNodeConnection(ctx, l.node, l.connected);
      }
    }
  }
  await publishBridge(ctx, bridge);
  for (const p of observed.panels) {
    const s = await panelState(ctx, p.panel);
    if (s) ctx.bus.publish('state', 'panel', s);
  }
}

export async function onBridgeConnection(ctx: Ctx, bridge: string, connected: boolean) {
  const doc = (await bridgeDocs(ctx).get(bridge)) ?? { _id: bridge, site: ctx.topo?.bridges.get(bridge)?.site ?? 'unknown', connected, last_seen: null, observed: null };
  doc.connected = connected;
  doc.last_seen = iso(ctx.clock());
  await bridgeDocs(ctx).put(doc);
  await emitEvent(ctx, { source: 'bridge', level: connected ? 'info' : 'warning', site: doc.site, message: `bridge ${bridge} ${connected ? 'connected' : 'disconnected'}` });
  await publishBridge(ctx, bridge);
}

/** What power a room's panels should have now: an explicit room power override, or the schedule. */
export function expectedPower(ctx: Ctx, spec: BridgeSpec, room: string, desired: 'on' | 'off' | 'schedule'): 'on' | 'off' | null {
  if (desired !== 'schedule') return desired;
  const now = iso(ctx.clock());
  const past = spec.schedule.transitions.filter((t) => t.room === room && t.at <= now);
  const last = past.at(-1);
  return last ? (last.action === 'room_on' ? 'on' : 'off') : null;
}

// ── contract objects ──

function stale(ctx: Ctx, at: string | null | undefined, afterS = ctx.config.staleAfterS) {
  return !at || ctx.clock().getTime() - new Date(at).getTime() > afterS * 1000;
}

export async function nodeState(ctx: Ctx, node: string): Promise<z.infer<typeof NodeState> | null> {
  const t = ctx.topo;
  const n = t?.nodes.get(node);
  if (!n) return null;
  const doc = await getNodeDoc(ctx, node);
  const spec = n.management === 'supervisor' ? await currentSpec<NodeSpec>(ctx, 'node', node) : null;
  const o = doc.observed;
  return {
    node,
    connected: doc.connected,
    last_seen: doc.last_seen,
    legacy: n.management === 'legacy',
    image_version: o?.image_version ?? null,
    spec: spec ? { desired_generation: spec.generation, observed_generation: doc.ack?.generation ?? null, stale: !doc.connected || stale(ctx, o?.at) } : null,
    uptime_s: o?.uptime_s ?? null,
    cpu_pct: o?.cpu_pct ?? null,
    mem_pct: o?.mem_pct ?? null,
    temp_c: o?.temp_c ?? null,
    disk_free_pct: o?.disk_free_pct ?? null,
    clock_offset_ms: o?.clock_offset_ms ?? null,
    drift: await driftOf(ctx, node),
    observed_at: o?.at ?? doc.last_seen ?? iso(new Date(0))
  };
}

export async function outputState(ctx: Ctx, output: string): Promise<z.infer<typeof OutputState> | null> {
  const info = ctx.topo?.outputs.get(output);
  if (!info) return null;
  const n = ctx.topo!.nodes.get(info.node)!;
  const doc = await getNodeDoc(ctx, info.node);
  const { overrides, setups } = await loadRuntime(ctx);
  const want = nodeOutputs(ctx.topo!, info.node, overrides, setups).find((x) => x.output === output)!;
  const ob = doc.observed?.outputs.find((x) => x.output === output);
  const legacy = n.management === 'legacy';
  return {
    output,
    wall: info.wall,
    c: info.c,
    r: info.r,
    enabled: want.enabled,
    browser: ob && doc.connected
      ? legacy
        ? null
        : { running: !!ob.running, loaded: !!ob.loaded, url_matches: ob.url === want.url, last_error: ob.last_error, crashes_24h: ob.crashes_24h ?? 0, last_crash_at: ob.last_crash_at }
      : legacy
        ? null
        : { running: false, loaded: false, url_matches: false, last_error: doc.connected ? 'not reported' : 'node not connected', crashes_24h: ob?.crashes_24h ?? 0, last_crash_at: ob?.last_crash_at ?? null },
    annotations: ob?.annotations ?? {},
    drift: await driftOf(ctx, output),
    observed_at: doc.observed?.at ?? doc.last_seen ?? iso(new Date(0))
  };
}

async function activeBridgeObserved(ctx: Ctx, site: string) {
  const docs = await bridgeDocs(ctx).find({ site, connected: true });
  return docs.find((d) => d.observed?.active) ?? docs[0] ?? null;
}

export async function panelState(ctx: Ctx, panel: string): Promise<z.infer<typeof PanelState> | null> {
  const p = ctx.topo?.panels.get(panel);
  if (!p) return null;
  const b = await activeBridgeObserved(ctx, p.site);
  const ob = b?.observed?.panels.find((x) => x.panel === panel);
  let manual: z.infer<typeof PanelState>['manual_change'] = null;
  if (ob?.manual_change_since) {
    const room = ctx.topo!.rooms.get(p.room)!;
    let grace: string | null = null;
    if (room.manual_change_grace === 'until_next_transition') {
      const { holds } = await loadRuntime(ctx);
      const { from, to } = scheduleWindow(ctx.clock());
      grace = roomTransitions(ctx.topo!, room.id, holds, from, to).find((t) => t.at > ob.manual_change_since!)?.at ?? null;
    } else grace = iso(new Date(new Date(ob.manual_change_since).getTime() + parseIsoDuration(room.manual_change_grace)));
    manual = { since: ob.manual_change_since, grace_until: grace };
  }
  return {
    panel,
    reachable: ob?.reachable ?? false,
    power: ob?.power ?? 'unknown',
    input: ob?.input ?? null,
    temp_c: ob?.temp_c ?? null,
    errors: ob?.errors ?? (b ? [] : ['no bridge connected']),
    manual_change: manual,
    drift: await driftOf(ctx, panel),
    observed_at: b?.observed?.at ?? iso(new Date(0))
  };
}

export async function bridgeState(ctx: Ctx, bridge: string): Promise<z.infer<typeof BridgeState> | null> {
  if (!ctx.topo?.bridges.has(bridge)) return null;
  const d = await bridgeDocs(ctx).get(bridge);
  return {
    bridge,
    connected: d?.connected ?? false,
    version: d?.observed?.version ?? 'unknown',
    uptime_s: d?.observed?.uptime_s ?? 0,
    wan_ok: d?.connected ? (d.observed?.wan_ok ?? false) : false,
    buffer_bytes: d?.observed?.buffer_bytes ?? 0,
    observed_at: d?.observed?.at ?? d?.last_seen ?? iso(new Date(0))
  };
}

export async function wallSummary(ctx: Ctx, wall: string): Promise<z.infer<typeof WallSummary> | null> {
  const t = ctx.topo;
  if (!t?.walls.has(wall)) return null;
  const outs = t.outputsOfWall(wall);
  const attention: z.infer<typeof WallSummary>['attention'] = [];
  let ok = 0;
  let observedAt = iso(new Date(0));
  for (const o of outs) {
    const s = (await outputState(ctx, o.output))!;
    if (s.observed_at > observedAt) observedAt = s.observed_at;
    const legacyUp = s.browser === null && (await getNodeDoc(ctx, o.node)).connected;
    if ((s.browser && s.browser.loaded && s.browser.url_matches) || legacyUp) ok++;
    else if (s.enabled) attention.push({ severity: 'error', target: o.output, text_key: s.browser?.running ? 'output.not_loaded' : 'output.not_running', since: s.observed_at });
    if (s.browser && s.browser.crashes_24h >= 3) attention.push({ severity: 'warning', target: o.output, text_key: 'output.crashing', since: s.browser.last_crash_at ?? s.observed_at });
    for (const d of s.drift) attention.push({ severity: 'warning', target: o.output, text_key: `drift.${d.field}`, since: d.first_seen });
  }
  for (const p of [...t.panels.values()].filter((x) => x.wall === wall)) {
    const s = (await panelState(ctx, p.panel.id))!;
    const model = t.state.models.panels[p.panel.model];
    if (!s.reachable) attention.push({ severity: 'warning', target: p.panel.id, text_key: 'panel.unreachable', since: s.observed_at });
    if (s.temp_c !== null && model?.temp_warn_c !== undefined && s.temp_c >= model.temp_warn_c) attention.push({ severity: s.temp_c >= (model.temp_max_c ?? Infinity) ? 'error' : 'warning', target: p.panel.id, text_key: 'panel.warm', since: s.observed_at });
    for (const d of s.drift) attention.push({ severity: 'warning', target: p.panel.id, text_key: `drift.${d.field}`, since: d.first_seen });
  }
  return { wall, outputs_total: outs.length, outputs_ok: ok, attention, observed_at: observedAt };
}

async function publishNode(ctx: Ctx, node: string) {
  const s = await nodeState(ctx, node);
  if (s) ctx.bus.publish('state', 'node', s);
  const walls = new Set<string>();
  for (const o of ctx.topo?.outputsOfNode(node) ?? []) {
    const os = await outputState(ctx, o.output);
    if (os) ctx.bus.publish('state', 'output', os);
    if (o.wall) walls.add(o.wall);
  }
  for (const w of walls) {
    const ws = await wallSummary(ctx, w);
    if (ws) ctx.bus.publish('state', 'wall_summary', ws);
  }
}

async function publishBridge(ctx: Ctx, bridge: string) {
  const s = await bridgeState(ctx, bridge);
  if (s) ctx.bus.publish('state', 'bridge', s);
}
