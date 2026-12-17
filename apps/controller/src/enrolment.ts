// Enrolment: a machine that connects with a key no node is enrolled with waits here until an administrator approves
// it in the console. It proves it holds the key (it signs the session nonce) and says what it is (MachineFacts), so
// the administrator can tell which machine it is, and spot one already known that came back with a new key. An
// approved machine is kept in MongoDB (`machines`) and joins the topology at once; its screens are then placed on a
// wall by wall setup (wall-setup.ts). Nothing about enrolment is kept anywhere else.
import type { EnrolledMachine, Enrolment, EnrolmentApprove, MachineFacts } from '@ove/facility-api';
import { type DesiredState, enrolmentCode, type NodeFile } from '@ove/spec-schema';
import type { z } from 'zod';
import { actorOf, audit, can, type Principal } from './access';
import type { Ctx } from './context';
import { emitEvent } from './events';
import type { Hwm } from './hwm';
import { OpError } from './operations';
import type { Footprint } from './topology';
import { iso } from './util';

/** A machine waiting for approval or refused (`enrolments`, keyed by key fingerprint). */
export type EnrolmentDoc = {
  _id: string;
  node: string;
  public_key: string;
  status: 'pending' | 'refused';
  site: string | null;
  via_bridge: string | null;
  remote: string;
  facts: MachineFacts | null;
  first_seen: string;
  last_seen: string;
};

/** An enrolled machine (`machines`, keyed by node id). */
export type MachineDoc = {
  _id: string;
  site: string;
  fingerprint: string;
  serial: string;
  mac: string;
  model: string;
  image_ring: string;
  segment: string;
  outputs: { connector: string; mode: string }[];
  facts: MachineFacts | null;
  enrolled_at: string;
  enrolled_by: { person: string | null; via: string };
};

/** At most this many machines wait at once; more are turned away, so a flood of new keys cannot fill the store. */
export const MAX_PENDING = 500;
const DEFAULT_MODE = '1920x1080@60';
const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

const enrolments = (ctx: Ctx) => ctx.store.collection<EnrolmentDoc>('enrolments');
const machines = (ctx: Ctx) => ctx.store.collection<MachineDoc>('machines');

const normMac = (m: string) => m.toLowerCase().replace(/-/g, ':');

/** The configuration with enrolled machines in it: new nodes, or the new key (and serial, MAC) of a known one. */
export async function withMachines(ctx: Ctx, desired: DesiredState): Promise<DesiredState> {
  const all = await machines(ctx).find({});
  if (!all.length) return desired;
  const sites = new Set(desired.sites.map((s) => s.id));
  const byId = new Map(all.filter((m) => sites.has(m.site)).map((m) => [m._id, m]));
  const node = (m: MachineDoc, base?: NodeFile): NodeFile => ({
    id: m._id,
    site: m.site,
    management: 'supervisor',
    serial: m.serial,
    mac: m.mac,
    ...(base?.ip ? { ip: base.ip } : {}),
    segment: base?.segment ?? m.segment,
    fingerprint: m.fingerprint,
    model: m.model,
    outputs: base?.outputs ?? m.outputs.map((o) => ({ connector: o.connector, mode: o.mode, rotation: 0 as const })),
    image_ring: m.image_ring
  });
  const nodes = desired.nodes.map((n) => {
    const m = byId.get(n.id);
    if (!m) return n;
    byId.delete(n.id);
    return node(m, n);
  });
  for (const m of byId.values()) nodes.push(node(m));
  return { ...desired, nodes };
}

type Waiting = { promote: () => Promise<void>; close: (reason: string) => void };

export class Enrolments {
  /** Machines connected now and waiting, by fingerprint: approving one starts its session without a reconnect. */
  private waiting = new Map<string, Waiting>();

  constructor(private hwm: Hwm) {}

  private get ctx() {
    return this.hwm.ctx;
  }
  private get topo() {
    const t = this.ctx.topo;
    if (!t) throw new OpError('unavailable', 'the controller has no configuration loaded');
    return t;
  }

  /** Who may approve a machine of this site: an administrator of the site, or of everything when it has none. */
  private footprint(site: string | null): Footprint | null {
    return site ? this.topo.footprint(site) : null;
  }
  private async need(pr: Principal, site: string | null, action: string, target: string) {
    if (await can(this.ctx, pr, this.footprint(site), { cap: 'admin' })) return;
    await audit(this.ctx, pr, action, [target], 'denied');
    throw new OpError('forbidden', site ? `enrolling machines at ${site} needs the administrator role there` : 'a machine with no site needs an administrator of every site');
  }

  /**
   * A machine proved its key but is not enrolled with it. Records it (or refreshes it) and keeps its session open
   * while it waits; returns false when it must be turned away (refused, or too many waiting).
   */
  async arrived(
    hello: { id: string; public_key: string; facts?: MachineFacts },
    fp: string,
    ch: { remote: string; viaBridge: string | null },
    w: Waiting
  ): Promise<'waiting' | 'refused' | 'full'> {
    const ctx = this.ctx;
    const now = iso(ctx.clock());
    const site = ch.viaBridge ? (ctx.topo?.bridges.get(ch.viaBridge)?.site ?? null) : null;
    const prev = await enrolments(ctx).get(fp);
    if (prev?.status === 'refused') {
      await enrolments(ctx).patch(fp, { last_seen: now });
      return 'refused';
    }
    if (!prev && (await enrolments(ctx).count({ status: 'pending' })) >= MAX_PENDING) {
      await emitEvent(ctx, { source: 'spec', level: 'warning', site: site ?? undefined, message: `turned away machine ${hello.id} (${enrolmentCode(fp)}): ${MAX_PENDING} machines are already waiting for enrolment` });
      return 'full';
    }
    await enrolments(ctx).put({
      _id: fp,
      node: hello.id,
      public_key: hello.public_key,
      status: 'pending',
      site,
      via_bridge: ch.viaBridge,
      remote: ch.remote,
      facts: hello.facts ?? prev?.facts ?? null,
      first_seen: prev?.first_seen ?? now,
      last_seen: now
    });
    this.waiting.get(fp)?.close('replaced by a newer session');
    this.waiting.set(fp, w);
    if (!prev) {
      await emitEvent(ctx, { source: 'spec', level: 'info', site: site ?? undefined, message: `machine ${hello.id} (${enrolmentCode(fp)}) asks to be enrolled${ch.viaBridge ? ` through ${ch.viaBridge}` : ''}` });
    }
    return 'waiting';
  }

  /** The waiting session ended. */
  left(fp: string, w: Waiting) {
    if (this.waiting.get(fp) === w) this.waiting.delete(fp);
  }

  private matches(d: EnrolmentDoc): Enrolment['matches'] {
    const out: Enrolment['matches'] = [];
    const serial = d.facts?.serial?.trim().toLowerCase();
    const macs = new Set((d.facts?.macs ?? []).map(normMac));
    for (const n of this.topo.nodes.values()) {
      const by: ('id' | 'serial' | 'mac')[] = [];
      if (n.id === d.node) by.push('id');
      if (serial && serial !== 'unknown' && n.serial.toLowerCase() === serial) by.push('serial');
      if (macs.has(normMac(n.mac))) by.push('mac');
      if (by.length) out.push({ node: n.id, by });
    }
    return out;
  }

  private public(d: EnrolmentDoc): Enrolment {
    return {
      fingerprint: d._id,
      code: enrolmentCode(d._id),
      node: d.node,
      status: d.status,
      site: d.site,
      via_bridge: d.via_bridge,
      remote: d.remote,
      facts: d.facts,
      first_seen: d.first_seen,
      last_seen: d.last_seen,
      connected: this.waiting.has(d._id),
      matches: this.matches(d)
    };
  }

  /** Machines waiting or refused that this person may enrol, newest first. */
  async list(pr: Principal): Promise<Enrolment[]> {
    const all = (await enrolments(this.ctx).find({})).sort((a, b) => b.last_seen.localeCompare(a.last_seen));
    const out: Enrolment[] = [];
    for (const d of all) if (await can(this.ctx, pr, this.footprint(d.site), { cap: 'admin' }, false)) out.push(this.public(d));
    return out;
  }

  private async doc(fp: string) {
    const d = await enrolments(this.ctx).get(fp);
    if (!d) throw new OpError('not_found', `no machine is waiting with key ${fp}`);
    return d;
  }

  async approve(pr: Principal, fp: string, body: z.infer<typeof EnrolmentApprove>): Promise<EnrolledMachine> {
    const ctx = this.ctx;
    const t = this.topo;
    const d = await this.doc(fp);
    if (d.site && body.site && body.site !== d.site) throw new OpError('invalid', `this machine came through a bridge of ${d.site}, not ${body.site}`);
    const site = d.site ?? body.site;
    if (!site) throw new OpError('invalid', 'this machine connected directly: choose its site');
    if (!t.sites.has(site)) throw new OpError('invalid', `unknown site ${site}`);
    await this.need(pr, site, 'node.enrol', d.node);

    const existing = t.nodes.get(d.node);
    if (existing) {
      if (existing.site !== site) throw new OpError('conflict', `node ${d.node} belongs to ${existing.site}`);
      if (!body.replace) throw new OpError('conflict', `node ${d.node} is already enrolled with another key; approve it as a replacement to give it this one`);
    }
    for (const n of t.nodes.values()) if (n.fingerprint === fp && n.id !== d.node) throw new OpError('conflict', `node ${n.id} is already enrolled with this key`);

    const monitors = d.facts?.monitors ?? [];
    const outputs = existing ? existing.outputs.map((o) => ({ connector: o.connector, mode: o.mode })) : monitors.map((m) => ({ connector: m.connector, mode: m.mode ?? DEFAULT_MODE }));
    if (!outputs.length) throw new OpError('invalid', `machine ${d.node} reported no screens`);
    const models = t.state.models.nodes;
    const model = body.model ?? existing?.model ?? Object.entries(models).find(([, m]) => m.outputs >= outputs.length)?.[0];
    if (!model || !models[model]) throw new OpError('invalid', body.model ? `unknown node model ${body.model}` : 'no node model in the configuration has enough outputs');
    if (models[model]!.outputs < outputs.length) throw new OpError('invalid', `model ${model} has ${models[model]!.outputs} outputs; this machine has ${outputs.length}`);
    const ring = body.image_ring ?? existing?.image_ring ?? Object.keys(t.state.images.rings)[0];
    if (!ring || !t.state.images.rings[ring]) throw new OpError('invalid', body.image_ring ? `unknown image ring ${body.image_ring}` : 'the configuration has no image ring');
    const bridge = d.via_bridge ? t.state.sites.find((s) => s.id === site)?.bridges.find((b) => b.id === d.via_bridge) : undefined;
    const mac = (d.facts?.macs ?? []).map(normMac).find((m) => MAC.test(m) && m !== '00:00:00:00:00:00');

    const now = iso(ctx.clock());
    const doc: MachineDoc = {
      _id: d.node,
      site,
      fingerprint: fp,
      serial: d.facts?.serial || existing?.serial || 'unknown',
      mac: mac ?? existing?.mac ?? '00:00:00:00:00:00',
      model,
      image_ring: ring,
      segment: existing?.segment ?? bridge?.segments[0] ?? 'default',
      outputs,
      facts: d.facts,
      enrolled_at: now,
      enrolled_by: actorOf(pr).requestedBy
    };
    await machines(ctx).put(doc);
    await enrolments(ctx).delete(fp);
    await audit(ctx, pr, 'node.enrol', [d.node], 'succeeded', { reason: existing ? `replaced the key of ${d.node} with ${enrolmentCode(fp)}` : `enrolled with key ${enrolmentCode(fp)}` });
    await emitEvent(ctx, { source: 'audit', level: 'info', site, node: null, message: `machine ${d.node} (${enrolmentCode(fp)}) enrolled${existing ? ' with a new key' : ''}` });
    if (existing) this.hwm.sessions.nodes.get(d.node)?.close('its key was replaced');
    await this.hwm.rebuildTopology();
    const w = this.waiting.get(fp);
    this.waiting.delete(fp);
    if (w) await w.promote();
    return this.machinePublic(doc);
  }

  async refuse(pr: Principal, fp: string): Promise<Enrolment> {
    const d = await this.doc(fp);
    await this.need(pr, d.site, 'node.enrol.refuse', d.node);
    await enrolments(this.ctx).patch(fp, { status: 'refused' });
    await audit(this.ctx, pr, 'node.enrol.refuse', [d.node], 'succeeded', { reason: `key ${enrolmentCode(fp)}` });
    this.waiting.get(fp)?.close('enrolment refused');
    this.waiting.delete(fp);
    return this.public({ ...d, status: 'refused' });
  }

  /** Forgets a waiting or refused machine; if it connects again it waits again. */
  async forget(pr: Principal, fp: string): Promise<void> {
    const d = await this.doc(fp);
    await this.need(pr, d.site, 'node.enrol.forget', d.node);
    await enrolments(this.ctx).delete(fp);
    await audit(this.ctx, pr, 'node.enrol.forget', [d.node], 'succeeded', { reason: `key ${enrolmentCode(fp)}` });
    this.waiting.get(fp)?.close('enrolment forgotten');
    this.waiting.delete(fp);
  }

  machinePublic(m: MachineDoc): EnrolledMachine {
    return {
      node: m._id,
      site: m.site,
      fingerprint: m.fingerprint,
      code: enrolmentCode(m.fingerprint),
      serial: m.serial,
      mac: m.mac,
      model: m.model,
      image_ring: m.image_ring,
      outputs: m.outputs,
      facts: m.facts,
      enrolled_at: m.enrolled_at,
      enrolled_by: m.enrolled_by
    };
  }

  async machines(pr: Principal): Promise<EnrolledMachine[]> {
    const out: EnrolledMachine[] = [];
    for (const m of (await machines(this.ctx).find({})).sort((a, b) => a._id.localeCompare(b._id)))
      if (await can(this.ctx, pr, this.footprint(this.topo.sites.has(m.site) ? m.site : null), { cap: 'admin' }, false)) out.push(this.machinePublic(m));
    return out;
  }

  /** Removes an enrolled machine: its key no longer opens a session (a configured node falls back to its own key). */
  async unenrol(pr: Principal, id: string): Promise<void> {
    const m = await machines(this.ctx).get(id);
    if (!m) throw new OpError('not_found', `machine ${id} was not enrolled in the console`);
    await this.need(pr, this.topo.sites.has(m.site) ? m.site : null, 'node.unenrol', id);
    await machines(this.ctx).delete(id);
    await audit(this.ctx, pr, 'node.unenrol', [id], 'succeeded', { reason: `key ${enrolmentCode(m.fingerprint)}` });
    this.hwm.sessions.nodes.get(id)?.close('unenrolled');
    await this.hwm.rebuildTopology();
  }
}
