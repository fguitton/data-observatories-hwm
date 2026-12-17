// Derived layer: specs per node and per bridge from authored state plus runtime overrides, with generations.
import { canonicalJson, sha256Hex, signDocument, SPEC_SCHEMA, type BridgeSpec, type NodeSpec, type NodeSpecOutput } from '@ove/spec-schema';
import type { Ctx } from './context';
import { applyHolds, authoredTransitions } from './desired/schedule';
import { patternUrl, type SetupDoc } from './setup-pattern';
import { defaultPanelPort, type Topology } from './topology';
import { iso } from './util';

export type Override =
  | { _id: string; kind: 'out_of_service'; target: string; by: string; reason: string; created_at: string; expires_at: string | null }
  | { _id: string; kind: 'panel_input'; target: string; value: string; by: string; reason: string; created_at: string; expires_at: string | null }
  | { _id: string; kind: 'room_power'; target: string; value: 'on' | 'off'; by: string; reason: string; created_at: string; expires_at: string | null };

export type HoldDoc = { _id: string; wall: string; room: string; until: string; reason: string; by: { person: string | null; via: string }; created_at: string; ended_at: string | null };

export type SpecDoc = { _id: string; kind: 'node' | 'bridge'; device: string; generation: number; hash: string; spec: NodeSpec | BridgeSpec };

const HORIZON_DAYS = 14;
const QUERY_ALLOWLIST = ['w', 'c', 'r'];

function activeOverrides(all: Override[], now: Date): Override[] {
  return all.filter((o) => !o.expires_at || o.expires_at > iso(now));
}

export async function loadRuntime(ctx: Ctx) {
  const now = ctx.clock();
  const overrides = activeOverrides(await ctx.store.collection<Override>('overrides').find({}), now);
  const holds = await ctx.store.collection<HoldDoc>('holds').find({ ended_at: null, until: { $gt: iso(now) } });
  const setups = await ctx.store.collection<SetupDoc>('wall_setups').find({});
  return { overrides, holds, setups };
}

function imageFor(t: Topology, node: string) {
  const rings = t.state.images.rings;
  const explicit = Object.values(rings).find((r) => r.nodes?.includes(node));
  const ring = explicit ?? rings[t.nodes.get(node)!.image_ring]!;
  return { target_version: ring.version, update_window: ring.update_window ?? null, rollback_after_s: t.state.images.rollback_after_s };
}

export function nodeOutputs(t: Topology, node: string, overrides: Override[], setups: SetupDoc[] = []): NodeSpecOutput[] {
  const n = t.nodes.get(node)!;
  const setup = setups.find((s) => s.machines.some((m) => m.node === node));
  return n.outputs.map((o) => {
    const id = `${node}/${o.connector}`;
    const info = t.outputs.get(id)!;
    if (setup) return setupOutput(t, setup, node, id, o, overrides);
    const wall = info.wall ? t.walls.get(info.wall)! : null;
    const url = wall ? wall.url_template.replaceAll('{wall}', wall.id).replaceAll('{c}', String(info.c)).replaceAll('{r}', String(info.r)) : null;
    const outOfService = overrides.some((x) => x.kind === 'out_of_service' && (x.target === id || x.target === node));
    return {
      output: id,
      connector: o.connector,
      mode: o.mode,
      rotation: o.rotation,
      wall: info.wall,
      c: info.c,
      r: info.r,
      url,
      profile: `out-${o.connector.toLowerCase()}`,
      policy: wall?.policy ?? null,
      enabled: !!wall && !outOfService
    };
  });
}

/** The browser policy of screens in wall setup: the pattern page and nothing else. */
export const SETUP_POLICY = 'ove-hwm-setup';

/** A screen of a machine in wall setup: the setup pattern at the admin's current guess, whatever it showed before. */
function setupOutput(t: Topology, setup: SetupDoc, node: string, id: string, o: { connector: string; mode: string; rotation: number }, overrides: Override[]): NodeSpecOutput {
  const wall = t.walls.get(setup.wall)!;
  const pos = Object.entries(setup.draft).find(([, out]) => out === id)?.[0] ?? null;
  const [c, r] = pos ? (pos.split(':').map(Number) as [number, number]) : [null, null];
  const m = setup.machines.find((x) => x.node === node)!;
  const blink = setup.flash?.node === node ? 6 : 0;
  return {
    output: id,
    connector: o.connector,
    mode: o.mode,
    rotation: o.rotation,
    wall: setup.wall,
    c,
    r,
    // the flash counter is in the URL, so asking again makes the page load again and blink again
    url: patternUrl({ cols: wall.grid.cols, rows: wall.grid.rows, c, r, code: m.code, label: `${node} · ${o.connector}`, hue: m.hue, blink }) + (blink ? `#${setup.flash!.n}` : ''),
    profile: `out-${o.connector.toLowerCase()}`,
    policy: SETUP_POLICY,
    enabled: !overrides.some((x) => x.kind === 'out_of_service' && (x.target === id || x.target === node))
  };
}

export function deriveNodeSpec(t: Topology, node: string, overrides: Override[], setups: SetupDoc[] = []): Omit<NodeSpec, 'generation' | 'issued_at' | 'signature'> {
  const outputs = nodeOutputs(t, node, overrides, setups);
  const policies: NodeSpec['policies'] = {};
  for (const id of new Set(outputs.map((o) => o.policy).filter((p): p is string => !!p))) {
    if (id === SETUP_POLICY) {
      policies[id] = { url_allowlist: ['data:text/html'], devtools: false, downloads: false, extensions: false, password_manager: false, first_run_prompts: false };
      continue;
    }
    const p = t.state.policies.find((x) => x.id === id)!;
    policies[id] = { url_allowlist: p.url_allowlist, devtools: p.devtools_for_users, downloads: p.downloads, extensions: p.extensions, password_manager: p.password_manager, first_run_prompts: p.first_run_prompts };
  }
  return {
    schema: SPEC_SCHEMA,
    node,
    image: imageFor(t, node),
    outputs,
    policies,
    supervisor: { console_min_level: 'warning', rate_per_output: 50, capture_max: '960x540' },
    telemetry: { buffer_max_mb: 500, buffer_max_days: 7, redaction_profile: 'default', query_allowlist: QUERY_ALLOWLIST }
  };
}

/** The schedule window starts at the current UTC day so the spec changes once a day, not on every derive. */
export function scheduleWindow(now: Date) {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  return { from, to: new Date(from.getTime() + HORIZON_DAYS * 86400000) };
}

export function roomTransitions(t: Topology, room: string, holds: HoldDoc[], from: Date, to: Date) {
  const r = t.rooms.get(room)!;
  return applyHolds(authoredTransitions(r, from, to), holds.filter((h) => h.room === room), from, to);
}

export function deriveBridgeSpec(
  t: Topology,
  bridge: string,
  overrides: Override[],
  holds: HoldDoc[],
  secrets: Map<string, string>,
  now: Date,
  setups: SetupDoc[] = []
): Omit<BridgeSpec, 'generation' | 'issued_at' | 'signature'> {
  const site = t.bridges.get(bridge)!.site;
  const rooms = t.roomsOfSite(site);
  const { from, to } = scheduleWindow(now);
  const refs = new Set<string>();
  const nodes = t.nodesOfSite(site).map((n) => {
    let legacy: BridgeSpec['nodes'][number]['legacy'] = null;
    if (n.management === 'legacy' && n.legacy) {
      refs.add(n.legacy.secret_ref);
      const outs = nodeOutputs(t, n.id, overrides, setups);
      legacy = {
        port: n.legacy.port,
        secret_ref: n.legacy.secret_ref,
        outputs: outs.map((o) => ({ output: o.output, connector: o.connector, display_id: Object.entries(n.legacy!.displays).find(([, conn]) => conn === o.connector)?.[0] ?? '', url: o.url, enabled: o.enabled }))
      };
    }
    return { node: n.id, mac: n.mac.toLowerCase(), ip: n.ip ?? null, segment: n.segment, management: n.management, legacy };
  });
  const panels: BridgeSpec['panels'] = [];
  for (const r of rooms) {
    const roomPower = overrides.find((o) => o.kind === 'room_power' && o.target === r.id) as Extract<Override, { kind: 'room_power' }> | undefined;
    for (const p of r.panels) {
      if (p.secret_ref) refs.add(p.secret_ref);
      const inputOverride = overrides.find((o) => o.kind === 'panel_input' && o.target === p.id) as Extract<Override, { kind: 'panel_input' }> | undefined;
      // The room's input applies only to panels whose model has it (a projector may not have "DisplayPort 1").
      const roomInput = r.sequences.room_on.input && t.state.models.panels[p.model]?.inputs.includes(r.sequences.room_on.input) ? r.sequences.room_on.input : null;
      panels.push({
        panel: p.id,
        room: r.id,
        protocol: p.protocol,
        host: p.host,
        port: defaultPanelPort(p),
        mdc_id: p.mdc_id ?? null,
        secret_ref: p.secret_ref ?? null,
        desired: { power: roomPower?.value ?? 'schedule', input: inputOverride?.value ?? p.input ?? roomInput },
        out_of_service: overrides.some((o) => o.kind === 'out_of_service' && o.target === p.id)
      });
    }
  }
  const secretsOut: Record<string, string> = {};
  for (const ref of [...refs].sort()) {
    const v = secrets.get(ref);
    if (v !== undefined) secretsOut[ref] = v;
  }
  return {
    schema: SPEC_SCHEMA,
    site,
    bridge,
    nodes,
    panels,
    schedule: { horizon_days: HORIZON_DAYS, transitions: rooms.flatMap((r) => roomTransitions(t, r.id, holds, from, to)).sort((a, b) => a.at.localeCompare(b.at)) },
    holds: holds.filter((h) => rooms.some((r) => r.id === h.room)).map((h) => ({ wall: h.wall, room: h.room, until: h.until, by: h.by.person ?? h.by.via, reason: h.reason })),
    sequences: rooms.map((r) => ({
      room: r.id,
      nodes: t.nodesOfRoom(r.id).map((id) => {
        const n = t.nodes.get(id)!;
        return { node: id, mac: n.mac.toLowerCase(), segment: n.segment };
      }),
      panels: r.panels.map((p) => p.id),
      room_on: { ...r.sequences.room_on, input: r.sequences.room_on.input ?? null },
      room_off: r.sequences.room_off
    })),
    manual_change_grace: Object.fromEntries(rooms.map((r) => [r.id, r.manual_change_grace])),
    update_mirror: { images: [...new Set(Object.values(t.state.images.rings).map((r) => r.version))].sort() },
    secrets: secretsOut
  };
}

/** Stores `body` as the device's spec. The generation rises only when the content changes; the result is signed. */
export async function commitSpec<T extends NodeSpec | BridgeSpec>(ctx: Ctx, kind: 'node' | 'bridge', device: string, body: Omit<T, 'generation' | 'issued_at' | 'signature'>): Promise<{ spec: T; changed: boolean }> {
  const col = ctx.store.collection<SpecDoc>('specs');
  const id = `${kind}:${device}`;
  const hash = sha256Hex(canonicalJson(body));
  const prev = await col.get(id);
  if (prev && prev.hash === hash) return { spec: prev.spec as T, changed: false };
  const generation = (prev?.generation ?? 0) + 1;
  const spec = signDocument(ctx.keys.privateKey, { ...body, generation, issued_at: iso(ctx.clock()) } as unknown as T);
  await col.put({ _id: id, kind, device, generation, hash, spec });
  await ctx.store.collection<{ _id: string; spec: NodeSpec | BridgeSpec; at: string }>('spec_history').put({ _id: `${id}@${generation}`, spec, at: iso(ctx.clock()) });
  return { spec, changed: true };
}

export async function currentSpec<T extends NodeSpec | BridgeSpec>(ctx: Ctx, kind: 'node' | 'bridge', device: string): Promise<T | null> {
  return ((await ctx.store.collection<SpecDoc>('specs').get(`${kind}:${device}`))?.spec as T) ?? null;
}
