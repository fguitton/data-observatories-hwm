// The controller: wires desired state, derived specs, device sessions, operations and alerts.
import type { z } from 'zod';
import type { Hold, HoldRequest } from '@ove/facility-api';
import type { BridgeSpec, NodeSpec } from '@ove/spec-schema';
import { canonicalJson, sha256Hex } from '@ove/spec-schema';
import type { Principal } from './access';
import { actorOf, audit, can } from './access';
import { evaluateAlerts } from './alerts';
import type { Ctx } from './context';
import { commitSpec, deriveBridgeSpec, deriveNodeSpec, loadRuntime, type HoldDoc } from './derive';
import { loadDesiredState, type FileSource, type LoadIssue } from './desired/loader';
import { Enrolments } from './enrolment';
import { emitEvent } from './events';
import { FrameStore } from './frames';
import { effectiveState, WallSetups } from './wall-setup';
import { Operations, OpError } from './operations';
import { Sessions } from './sessions';
import { Topology } from './topology';
import { iso, newId } from './util';

const MAX_HOLD_MS = 14 * 86400000;

export class Hwm {
  readonly sessions: Sessions;
  readonly ops: Operations;
  readonly bridgeActive = new Map<string, boolean>();
  /** Live frames, in memory only. */
  readonly frames: FrameStore;
  /** Wall setup: placing each machine's screens on a wall, solved by an admin against a pattern on the screens. */
  readonly setups: WallSetups;
  /** Machines waiting to be enrolled, and those enrolled in the console (MongoDB). */
  readonly enrolments: Enrolments;
  private alertTimer: ReturnType<typeof setInterval> | null = null;
  private deriving: Promise<void> = Promise.resolve();

  constructor(readonly ctx: Ctx) {
    this.sessions = new Sessions(this);
    this.ops = new Operations(this);
    this.setups = new WallSetups(this);
    this.enrolments = new Enrolments(this);
    this.frames = new FrameStore(ctx, { staleAfterMs: ctx.config.frameStaleAfterMs, watchMax: ctx.config.frameWatchMax, sendToNode: (node, m) => this.sessions.nodes.get(node)?.send(m) });
  }

  /** Load a revision of the authored layer. A revision that fails validation is rejected whole; the previous stays. */
  async loadDesired(src: FileSource): Promise<{ ok: true; generation: number; changed: boolean } | { ok: false; issues: LoadIssue[] }> {
    const ctx = this.ctx;
    const res = await loadDesiredState(src);
    if (!res.ok) {
      await emitEvent(ctx, { source: 'spec', level: 'error', message: `desired state ${src.revision} rejected: ${res.issues.length} issue(s); first: ${res.issues[0]!.file} ${res.issues[0]!.path} ${res.issues[0]!.message}` });
      return res;
    }
    ctx.desired = res.state;
    return this.rebuildTopology();
  }

  /**
   * Builds the topology from the loaded configuration with the machines enrolled in the console and each wall's
   * saved screen positions (wall setup), both stored in MongoDB. The topology generation rises whenever the result changes.
   */
  async rebuildTopology(): Promise<{ ok: true; generation: number; changed: boolean }> {
    const ctx = this.ctx;
    const state = await effectiveState(ctx, ctx.desired!);
    const kv = ctx.store.collection<{ _id: string; generation: number; hash: string; revision: string }>('kv');
    const { revision, ...content } = state;
    const hash = sha256Hex(canonicalJson(content));
    const prev = await kv.get('topology');
    const changed = !prev || prev.hash !== hash;
    const generation = changed ? (prev?.generation ?? 0) + 1 : prev.generation;
    await kv.put({ _id: 'topology', generation, hash, revision });
    ctx.topo = new Topology(state, generation);
    this.frames.prune();
    // A small index for the ingest service, which does not read desired state itself.
    await ctx.store.collection<{ _id: string; walls: Record<string, string>; rooms: Record<string, string>; nodes: Record<string, string> }>('kv').put({
      _id: 'topology_index',
      walls: Object.fromEntries(state.walls.map((w) => [w.id, w.room])),
      rooms: Object.fromEntries(state.rooms.map((r) => [r.id, r.site])),
      nodes: Object.fromEntries(state.nodes.map((n) => [n.id, n.site]))
    });
    if (changed) await emitEvent(ctx, { source: 'spec', level: 'info', message: `configuration ${revision} loaded as topology generation ${generation}` });
    await this.rederive();
    return { ok: true, generation, changed };
  }

  /** Derive every spec; push the ones whose generation rose to connected devices. Serialised. */
  rederive(): Promise<void> {
    this.deriving = this.deriving.then(() => this.doRederive()).catch((e) => console.error('[derive]', e));
    return this.deriving;
  }

  private async doRederive() {
    const ctx = this.ctx;
    const t = ctx.topo;
    if (!t) return;
    const { overrides, holds, setups } = await loadRuntime(ctx);
    for (const n of t.nodes.values()) {
      if (n.management !== 'supervisor') continue;
      const { spec, changed } = await commitSpec<NodeSpec>(ctx, 'node', n.id, deriveNodeSpec(t, n.id, overrides, setups));
      if (changed) {
        await emitEvent(ctx, { source: 'spec', level: 'info', node: n.id, spec_generation: spec.generation, message: `node spec generation ${spec.generation} issued` });
        this.sessions.nodes.get(n.id)?.send({ type: 'node_spec', spec });
      }
    }
    for (const b of t.bridges.values()) {
      const { spec, changed } = await commitSpec<BridgeSpec>(ctx, 'bridge', b.id, deriveBridgeSpec(t, b.id, overrides, holds, ctx.secrets, ctx.clock(), setups));
      if (changed) {
        await emitEvent(ctx, { source: 'spec', level: 'info', site: b.site, spec_generation: spec.generation, message: `bridge ${b.id} spec generation ${spec.generation} issued` });
        this.sessions.bridges.get(b.id)?.send({ type: 'bridge_spec', spec });
      }
    }
  }

  async nodeSpec(id: string): Promise<NodeSpec | null> {
    await this.deriving;
    return ((await this.ctx.store.collection<{ _id: string; spec: NodeSpec }>('specs').get(`node:${id}`))?.spec as NodeSpec) ?? null;
  }
  async bridgeSpec(id: string): Promise<BridgeSpec | null> {
    await this.deriving;
    return ((await this.ctx.store.collection<{ _id: string; spec: BridgeSpec }>('specs').get(`bridge:${id}`))?.spec as BridgeSpec) ?? null;
  }

  // ── holds ──

  async listHolds(room?: string): Promise<z.infer<typeof Hold>[]> {
    const f: Record<string, unknown> = { ended_at: null, until: { $gt: iso(this.ctx.clock()) } };
    if (room) f.room = room;
    return (await this.ctx.store.collection<HoldDoc>('holds').find(f, { sort: { until: 1 } })).map(publicHold);
  }

  async createHold(pr: Principal, req: z.infer<typeof HoldRequest>): Promise<z.infer<typeof Hold>> {
    const ctx = this.ctx;
    const t = ctx.topo;
    const wall = t?.walls.get(req.wall);
    if (!t || !wall) throw new OpError('not_found', `unknown wall ${req.wall}`);
    const fp = t.footprint(wall.room)!; // holds need Room power on the wall's room
    if (!(await can(ctx, pr, fp, { cap: 'holds' }))) {
      await audit(ctx, pr, 'hold.create', [req.wall], 'denied', { reason: req.reason });
      throw new OpError('forbidden', `no grant allows holds in ${wall.room}`);
    }
    const now = ctx.clock();
    if (req.until <= iso(now)) throw new OpError('invalid', 'until must be in the future', [{ path: ['until'], message: 'in the past' }]);
    if (new Date(req.until).getTime() - now.getTime() > MAX_HOLD_MS) throw new OpError('invalid', 'a hold may last at most 14 days', [{ path: ['until'], message: 'more than 14 days ahead' }]);
    const col = ctx.store.collection<HoldDoc>('holds');
    const overlapping = await col.find({ wall: req.wall, ended_at: null, until: { $gt: iso(now) } });
    if (overlapping.length) throw new OpError('conflict', `wall ${req.wall} already has a hold until ${overlapping[0]!.until}`);
    const id = newId('hold');
    const doc: HoldDoc = { _id: id, wall: req.wall, room: wall.room, until: req.until, reason: req.reason, by: actorOf(pr).requestedBy, created_at: iso(now), ended_at: null };
    await col.put(doc);
    await audit(ctx, pr, 'hold.create', [req.wall], 'succeeded', { reason: req.reason });
    await emitEvent(ctx, { source: 'audit', level: 'info', wall: req.wall, message: `hold on ${req.wall} until ${req.until}: ${req.reason}` });
    await this.rederive();
    return publicHold(doc);
  }

  async endHold(pr: Principal, id: string): Promise<void> {
    const ctx = this.ctx;
    const col = ctx.store.collection<HoldDoc>('holds');
    const h = await col.get(id);
    if (!h || h.ended_at) throw new OpError('not_found', `unknown hold ${id}`);
    const fp = ctx.topo?.footprint(h.room) ?? null;
    if (!(await can(ctx, pr, fp, { cap: 'holds' }))) {
      await audit(ctx, pr, 'hold.end', [h.wall], 'denied');
      throw new OpError('forbidden', `no grant allows holds in ${h.room}`);
    }
    await col.patch(id, { ended_at: iso(ctx.clock()) });
    await audit(ctx, pr, 'hold.end', [h.wall], 'succeeded');
    await emitEvent(ctx, { source: 'audit', level: 'info', wall: h.wall, message: `hold on ${h.wall} ended` });
    await this.rederive();
  }

  startBackground() {
    this.alertTimer = setInterval(() => {
      evaluateAlerts(this).catch((e) => console.error('[alerts]', e));
      // the bridge schedule window moves once a day; expired overrides and holds also change specs
      this.rederive();
    }, this.ctx.config.alertIntervalMs);
  }
  stopBackground() {
    if (this.alertTimer) clearInterval(this.alertTimer);
  }
}

function publicHold(h: HoldDoc): z.infer<typeof Hold> {
  return { id: h._id, wall: h.wall, until: h.until, reason: h.reason, by: h.by, created_at: h.created_at };
}
