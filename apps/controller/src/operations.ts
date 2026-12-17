// Operations: one-shot, signed, idempotent acts with a preview, a deadline and checks (04-desired-state.md, 05 Operations).
import { createHmac } from 'node:crypto';
import type { z } from 'zod';
import type { Operation, OperationRequest, Step } from '@ove/facility-api';
import { canonicalJson, sha256Hex, signDocument, type DeviceMessage, type NodeSpec, type OperationEnvelope } from '@ove/spec-schema';
import { actorOf, audit, can, type Principal } from './access';
import type { Override } from './derive';
import { currentSpec, loadRuntime, roomTransitions, scheduleWindow } from './derive';
import { emitEvent, queryEvents, eventFilter } from './events';
import type { Hwm } from './hwm';
import type { DeviceSession } from './sessions';
import { getNodeDoc, nodeState, outputState } from './state';
import type { Footprint } from './topology';
import { addMs, iso, newId, sleep } from './util';

type OperationT = z.infer<typeof Operation>;
type StepT = z.infer<typeof Step>;
type Req = z.infer<typeof OperationRequest>;
type Kind = Req['kind'];
export type OpDoc = OperationT & { _id: string; deadline: string; idem: string | null };
type Blob = { _id: string; kind: 'capture' | 'bundle'; mime: string; data: string; output: string | null; created_at: string; expires_at: Date; readable_footprint: string };

export class OpError extends Error {
  constructor(public code: 'invalid' | 'not_found' | 'forbidden' | 'conflict' | 'unavailable' | 'rate_limited', message: string, public details?: unknown) {
    super(message);
  }
}

const TARGET_KINDS: Record<Kind, Footprint['kind'][]> = {
  wake: ['node'],
  reboot: ['node'],
  restart_output: ['output'],
  reload_output: ['output'],
  identify: ['output', 'wall'],
  panel_power: ['panel'],
  panel_input: ['panel'],
  room_power: ['room'],
  capture: ['output'],
  diagnostics_bundle: ['output']
};
const DEADLINE_S: Record<Kind, number> = { wake: 240, reboot: 300, restart_output: 90, reload_output: 60, identify: 150, panel_power: 120, panel_input: 60, room_power: 900, capture: 60, diagnostics_bundle: 60 };
const CAPTURE_MIN_INTERVAL_MS = 10000;
const DEVICE_STEPS = new Set(['wake', 'reboot', 'restart_output', 'reload_output', 'identify', 'panel_power', 'panel_input', 'capture', 'node_reachable', 'panel_power_matches', 'panel_input_matches', 'uploaded']);

type Pending = { resolve: (m: Extract<DeviceMessage, { type: 'op_update' }>) => void; device: string; op: string };

export class Operations {
  private pending = new Map<string, Pending>();
  private lastCapture = new Map<string, number>();
  private running = new Set<string>();
  constructor(private hwm: Hwm) {}

  private get ctx() {
    return this.hwm.ctx;
  }
  private col() {
    return this.ctx.store.collection<OpDoc>('operations');
  }

  async get(id: string): Promise<OperationT | null> {
    const d = await this.col().get(id);
    return d ? publicOp(d) : null;
  }

  async list(filter: { target?: string; since?: string }, cursor: string | undefined, limit: number) {
    const f: Record<string, unknown> = { preview: false };
    if (filter.target) f.$or = [{ targets: filter.target }, { 'affects.outputs': filter.target }, { 'affects.panels': filter.target }, { 'affects.walls': filter.target }];
    if (filter.since) f.created_at = { $gte: filter.since };
    if (cursor) f._id = { $lt: cursor };
    const docs = await this.col().find(f, { sort: { _id: -1 }, limit: limit + 1 });
    const items = docs.slice(0, limit).map(publicOp);
    return { items, next_cursor: docs.length > limit ? items.at(-1)!.id : null };
  }

  /** Validate, authorise, preview or start. Throws OpError. */
  async create(pr: Principal, req: Req): Promise<{ op: OperationT; existing: boolean }> {
    const ctx = this.ctx;
    const t = ctx.topo;
    if (!t) throw new OpError('unavailable', 'no desired state loaded');
    const targets = [...new Set(req.targets)];
    const fps: Footprint[] = [];
    for (const id of targets) {
      const fp = t.footprint(id);
      if (!fp) throw new OpError('not_found', `unknown target ${id}`);
      if (!TARGET_KINDS[req.kind].includes(fp.kind)) throw new OpError('invalid', `${req.kind} does not apply to a ${fp.kind}`, [{ path: ['targets'], message: `expected ${TARGET_KINDS[req.kind].join(' or ')}` }]);
      fps.push(fp);
    }
    for (const fp of fps) {
      if (!(await can(ctx, pr, fp, { kind: req.kind }))) {
        await audit(ctx, pr, `operation.${req.kind}`, targets, 'denied', { reason: req.reason });
        throw new OpError('forbidden', `no grant allows ${req.kind} on ${fp.id}`);
      }
    }
    this.validateParams(req, fps);

    const now = ctx.clock();
    const principalKey = pr.kind === 'client' ? `client:${pr.client.id}` : `person:${pr.person.id}`;
    const bodyHash = sha256Hex(canonicalJson({ kind: req.kind, targets: req.targets, params: req.params, reason: req.reason }));
    const idem = `${principalKey}|${req.idempotency_key}`;
    if (!req.preview) {
      const prev = await ctx.store.collection<{ _id: string; op: string; hash: string }>('idempotency').get(idem);
      if (prev) {
        if (prev.hash !== bodyHash) throw new OpError('conflict', 'idempotency key reused with a different request');
        const op = await this.get(prev.op);
        if (op) return { op, existing: true };
      }
    }

    const affects = await this.affects(req.kind, fps);
    const steps = this.plan(req, fps);
    const id = newId('op');
    const doc: OpDoc = {
      _id: id,
      id,
      kind: req.kind,
      targets,
      affects,
      preview: req.preview,
      status: req.preview ? 'preview' : 'queued',
      steps,
      requested_by: actorOf(pr).requestedBy,
      reason: req.reason,
      result: null,
      created_at: iso(now),
      finished_at: req.preview ? iso(now) : null,
      error: null,
      deadline: iso(addMs(now, DEADLINE_S[req.kind] * 1000)),
      idem: req.preview ? null : idem
    };
    if (req.preview) return { op: publicOp(doc), existing: false };

    // Executors must be reachable now: operations are not queued (05-facility-api.md, `unavailable`).
    this.checkReachable(req.kind, fps);
    if (req.kind === 'capture') {
      for (const fp of fps) {
        const wall = fp.walls[0] ?? fp.id;
        if (now.getTime() - (this.lastCapture.get(wall) ?? 0) < CAPTURE_MIN_INTERVAL_MS) throw new OpError('rate_limited', `captures on ${wall} are limited to one per ${CAPTURE_MIN_INTERVAL_MS / 1000} s`);
      }
      for (const fp of fps) this.lastCapture.set(fp.walls[0] ?? fp.id, now.getTime());
    }
    if (!(await ctx.store.collection<{ _id: string; op: string; hash: string }>('idempotency').insert({ _id: idem, op: id, hash: bodyHash }))) {
      const prev = await ctx.store.collection<{ _id: string; op: string; hash: string }>('idempotency').get(idem);
      if (prev?.hash !== bodyHash) throw new OpError('conflict', 'idempotency key reused with a different request');
      return { op: (await this.get(prev.op))!, existing: true };
    }
    await this.col().put(doc);
    await audit(ctx, pr, `operation.${req.kind}`, targets, 'allowed', { reason: req.reason, operation: id });
    await emitEvent(ctx, { source: 'operation', level: 'info', message: `${req.kind} on ${targets.join(', ')} requested by ${doc.requested_by.person ?? doc.requested_by.via}: ${req.reason}`, ...singleRef(fps) });
    this.publish(doc);
    this.running.add(id);
    this.run(doc, req).finally(() => this.running.delete(id));
    return { op: publicOp(doc), existing: false };
  }

  private validateParams(req: Req, fps: Footprint[]) {
    const t = this.ctx.topo!;
    if (req.kind === 'panel_input') {
      for (const fp of fps) {
        const p = t.panel(fp.id)!;
        if (!p.inputs.includes(req.params.input)) throw new OpError('invalid', `panel ${fp.id} has no input "${req.params.input}"`, [{ path: ['params', 'input'], message: `one of ${p.inputs.join(', ')}` }]);
      }
    }
    if (req.kind === 'diagnostics_bundle') {
      const span = new Date(req.params.to).getTime() - new Date(req.params.from).getTime();
      if (span <= 0 || span > 24 * 3600000) throw new OpError('invalid', 'the window must be positive and at most 24 hours', [{ path: ['params'], message: 'from < to, ≤ 24 h' }]);
    }
  }

  private async affects(kind: Kind, fps: Footprint[]) {
    const t = this.ctx.topo!;
    const outputs = new Set<string>();
    const panels = new Set<string>();
    const walls = new Set<string>();
    for (const fp of fps) {
      let outs = fp.outputs;
      // A legacy restart restarts every browser on the node (10-transition.md §3).
      if (kind === 'restart_output' && fp.kind === 'output') {
        const node = t.nodes.get(t.outputs.get(fp.id)!.node)!;
        if (node.management === 'legacy') outs = t.outputsOfNode(node.id).map((o) => o.output);
      }
      if (kind === 'panel_power' || kind === 'panel_input') outs = [];
      if (kind === 'diagnostics_bundle' || kind === 'capture') outs = fp.outputs;
      for (const o of outs) {
        outputs.add(o);
        const w = t.outputs.get(o)?.wall;
        if (w) walls.add(w);
      }
      for (const p of fp.panels) {
        if (kind === 'identify' && fp.kind === 'wall') continue;
        panels.add(p);
        const w = t.panels.get(p)?.wall;
        if (w) walls.add(w);
      }
      if (fp.kind === 'wall' || fp.kind === 'room') for (const w of fp.walls) walls.add(w);
    }
    return { outputs: [...outputs].sort(), panels: [...panels].sort(), walls: [...walls].sort() };
  }

  private plan(req: Req, fps: Footprint[]): StepT[] {
    const t = this.ctx.topo!;
    const s = (name: string, target: string | null, status: StepT['status'] = 'pending', detail: string | null = null): StepT => ({ name, status, at: null, detail, target });
    const legacyNode = (id: string) => t.nodes.get(id)?.management === 'legacy';
    const out: StepT[] = [];
    for (const fp of fps) {
      switch (req.kind) {
        case 'wake':
          out.push(s('wake', fp.id), s('node_reachable', fp.id), s('node_connected', fp.id));
          break;
        case 'reboot':
          out.push(s('reboot', fp.id), s('node_connected', fp.id), s('outputs_loaded', fp.id, legacyNode(fp.id) ? 'skipped' : 'pending', legacyNode(fp.id) ? 'legacy node' : null));
          break;
        case 'restart_output':
        case 'reload_output': {
          const legacy = legacyNode(t.outputs.get(fp.id)!.node);
          out.push(s(req.kind, fp.id), s('output_loaded', fp.id, legacy ? 'skipped' : 'pending', legacy ? 'legacy node' : null));
          break;
        }
        case 'identify':
          for (const o of fp.outputs) {
            const legacy = legacyNode(t.outputs.get(o)!.node);
            out.push(s('identify', o, legacy ? 'skipped' : 'pending', legacy ? 'legacy node' : null));
          }
          break;
        case 'panel_power':
          out.push(s('panel_power', fp.id), s('panel_power_matches', fp.id));
          break;
        case 'panel_input':
          out.push(s('panel_input', fp.id), s('panel_input_matches', fp.id));
          break;
        case 'room_power':
          if (req.params.power === 'on') out.push(s('wake_nodes', fp.id), s('supervisors_reported', fp.id), s('panels_on', fp.id), s('panel_inputs', fp.id));
          else out.push(s('blank_outputs', fp.id), s('panels_off', fp.id), s('nodes_off', fp.id));
          break;
        case 'capture':
          out.push(s('capture', fp.id), s('uploaded', fp.id));
          break;
        case 'diagnostics_bundle':
          out.push(s('bundle_ready', fp.id));
          break;
      }
    }
    return out;
  }

  /** Which device executes `kind` for a target. Legacy nodes are driven by their site's bridge. */
  private executorFor(kind: Kind | 'blank' | 'node_off', fp: Footprint): DeviceSession | undefined {
    const t = this.ctx.topo!;
    const sessions = this.hwm.sessions;
    const site = fp.sites[0]!;
    if (kind === 'wake' || kind === 'panel_power' || kind === 'panel_input' || kind === 'room_power') return sessions.activeBridge(site);
    const nodeId = fp.kind === 'node' ? fp.id : t.outputs.get(fp.outputs[0] ?? '')?.node;
    if (!nodeId) return undefined;
    return t.nodes.get(nodeId)?.management === 'legacy' ? sessions.activeBridge(site) : sessions.nodes.get(nodeId);
  }

  private checkReachable(kind: Kind, fps: Footprint[]) {
    if (kind === 'diagnostics_bundle') return;
    const t = this.ctx.topo!;
    for (const fp of fps) {
      if (kind === 'identify') {
        const anyLive = fp.outputs.some((o) => t.nodes.get(t.outputs.get(o)!.node)!.management === 'legacy' || this.hwm.sessions.nodes.has(t.outputs.get(o)!.node));
        if (!anyLive) throw new OpError('unavailable', `no node of ${fp.id} is connected`);
        continue;
      }
      if (!this.executorFor(kind, fp)) throw new OpError('unavailable', kind === 'wake' || kind.startsWith('panel') || kind === 'room_power' ? `no site bridge connected for ${fp.id}` : `${fp.id} is not connected`);
    }
  }

  private envelope(op: OpDoc, device: string, kind: OperationEnvelope['kind'], targets: string[], params: Record<string, unknown>, seq: number): OperationEnvelope {
    return signDocument(this.ctx.keys.privateKey, {
      op_id: `${op.id}.${seq}`,
      kind,
      audience: device,
      targets,
      params,
      idempotency_key: `${op.idem ?? op.id}.${seq}`,
      issued_at: iso(this.ctx.clock()),
      deadline: op.deadline
    });
  }

  /** Send an envelope and wait for the device's final update (or the deadline). */
  private dispatch(op: OpDoc, dev: DeviceSession, env: OperationEnvelope, onProgress?: (m: Extract<DeviceMessage, { type: 'op_update' }>) => void): Promise<Extract<DeviceMessage, { type: 'op_update' }> | null> {
    return new Promise((resolve) => {
      const ms = Math.max(0, new Date(op.deadline).getTime() - this.ctx.clock().getTime());
      const timer = setTimeout(() => {
        this.pending.delete(env.op_id);
        resolve(null);
      }, ms);
      this.pending.set(env.op_id, {
        device: dev.id,
        op: op.id,
        resolve: (m) => {
          onProgress?.(m);
          if (m.done) {
            clearTimeout(timer);
            this.pending.delete(env.op_id);
            resolve(m);
          }
        }
      });
      dev.send({ type: 'operation', envelope: env });
    });
  }

  onDeviceUpdate(dev: DeviceSession, m: Extract<DeviceMessage, { type: 'op_update' }>) {
    const p = this.pending.get(m.op_id);
    if (!p || p.device !== dev.id) return; // only the audience may answer
    p.resolve(m);
  }

  deviceConnected(_s: DeviceSession) {}

  private async save(op: OpDoc) {
    await this.col().put(op);
    this.publish(op);
  }
  private publish(op: OpDoc) {
    this.ctx.bus.publish('state', 'operation', publicOp(op));
  }
  private setStep(op: OpDoc, name: string, target: string | null, status: StepT['status'], detail?: string | null) {
    const st = op.steps.find((x) => x.name === name && (x.target ?? null) === target);
    if (!st || st.status === 'skipped') return;
    st.status = status;
    st.at = iso(this.ctx.clock());
    if (detail !== undefined) st.detail = detail;
  }
  private mergeDeviceSteps(op: OpDoc, m: Extract<DeviceMessage, { type: 'op_update' }>) {
    for (const ds of m.steps) {
      const target = (ds as { target?: string | null }).target ?? null;
      for (const st of op.steps) {
        if (st.name === ds.name && DEVICE_STEPS.has(st.name) && (target === null || st.target === target) && st.status !== 'skipped') {
          st.status = ds.status;
          st.at = ds.at ?? iso(this.ctx.clock());
          if (ds.detail !== undefined) st.detail = ds.detail;
        }
      }
    }
  }

  private async run(op: OpDoc, req: Req) {
    const ctx = this.ctx;
    op.status = 'running';
    await this.save(op);
    try {
      if (req.kind === 'room_power') await this.runRoomPower(op, req.params.power);
      else if (req.kind === 'diagnostics_bundle') await this.runBundle(op, req.params);
      else await this.runSimple(op, req);
    } catch (e) {
      op.error = { code: 'internal', message: (e as Error).message };
    }
    const terminal = op.steps.every((s) => s.status !== 'pending');
    if (op.error) op.status = 'failed';
    else if (!terminal) op.status = 'deadline_exceeded';
    else op.status = op.steps.some((s) => s.status === 'failed') ? 'failed' : 'succeeded';
    if (op.status === 'deadline_exceeded') op.error = { code: 'deadline_exceeded', message: 'the operation did not finish in time' };
    op.finished_at = iso(ctx.clock());
    await this.save(op);
    const fps = op.targets.map((id) => ctx.topo?.footprint(id)).filter((x): x is Footprint => !!x);
    await emitEvent(ctx, { source: 'operation', level: op.status === 'succeeded' ? 'info' : 'error', message: `${op.kind} ${op.id} ${op.status}${op.error ? `: ${op.error.message}` : ''}`, ...singleRef(fps) });
  }

  private async runSimple(op: OpDoc, req: Exclude<Req, { kind: 'room_power' | 'diagnostics_bundle' }>) {
    const ctx = this.ctx;
    const t = ctx.topo!;
    // group targets by executing device
    const groups = new Map<string, { dev: DeviceSession; targets: string[] }>();
    const before = new Map<string, string | null>();
    for (const target of op.targets) {
      const fp = t.footprint(target)!;
      const leaves = req.kind === 'identify' ? fp.outputs : [target];
      for (const leaf of leaves) {
        const lfp = t.footprint(leaf)!;
        const dev = this.executorFor(req.kind, lfp);
        if (!dev) {
          for (const st of op.steps) if (st.target === leaf && st.status === 'pending') Object.assign(st, { status: 'failed', detail: 'not connected', at: iso(ctx.clock()) });
          continue;
        }
        const g = groups.get(dev.id) ?? { dev, targets: [] };
        g.targets.push(leaf);
        groups.set(dev.id, g);
        if (req.kind === 'reboot') before.set(leaf, (await getNodeDoc(ctx, leaf)).boot_id);
      }
    }
    let seq = 0;
    const actionAt = new Map<string, number>();
    const sends = [...groups.values()].map(async ({ dev, targets }) => {
      const params: Record<string, unknown> = { ...req.params };
      if (req.kind === 'wake') params.macs = Object.fromEntries(targets.map((n) => [n, t.nodes.get(n)!.mac.toLowerCase()]));
      const env = this.envelope(op, dev.id, req.kind, targets, params, ++seq);
      const done = await this.dispatch(op, dev, env, (m) => {
        this.mergeDeviceSteps(op, m);
        for (const ds of m.steps) if (ds.name === req.kind && ds.status === 'passed') for (const x of targets) actionAt.set(x, Date.now());
        void this.save(op);
      });
      if (done?.result && req.kind === 'capture') await this.storeCaptures(op, done.result);
      if (done?.error) for (const st of op.steps) if (targets.includes(st.target ?? '') && st.status === 'pending' && DEVICE_STEPS.has(st.name)) Object.assign(st, { status: 'failed', detail: done.error.message, at: iso(ctx.clock()) });
    });
    // controller-side checks run alongside device work until done or deadline
    const checks = this.watchChecks(op, req.kind, before, actionAt);
    await Promise.all(sends);
    await checks;
  }

  private async watchChecks(op: OpDoc, kind: Kind, before: Map<string, string | null>, actionAt: Map<string, number>) {
    const ctx = this.ctx;
    const deadline = new Date(op.deadline).getTime();
    while (ctx.clock().getTime() < deadline) {
      let changed = false;
      for (const st of op.steps) {
        if (st.status !== 'pending' || DEVICE_STEPS.has(st.name) || !st.target) continue;
        const target = st.target;
        if (st.name === 'node_connected') {
          const action = op.steps.find((x) => x.target === target && (x.name === 'reboot' || x.name === 'wake'));
          if (action?.status === 'failed') { this.setStep(op, st.name, target, 'skipped', 'action failed'); changed = true; }
          else if (action?.status === 'passed') {
            const doc = await getNodeDoc(ctx, target);
            const rebooted = kind !== 'reboot' || (doc.boot_id !== null && doc.boot_id !== before.get(target));
            if (doc.connected && rebooted) { this.setStep(op, st.name, target, 'passed'); changed = true; }
          }
        } else if (st.name === 'outputs_loaded') {
          if (op.steps.find((x) => x.target === target && x.name === 'node_connected')?.status !== 'passed') continue;
          const spec = await currentSpec<NodeSpec>(ctx, 'node', target);
          const states = await Promise.all((spec?.outputs ?? []).filter((o) => o.enabled).map((o) => outputState(ctx, o.output)));
          if (states.every((s) => s?.browser?.loaded && s.browser.url_matches)) { this.setStep(op, st.name, target, 'passed'); changed = true; }
        } else if (st.name === 'output_loaded') {
          const at = actionAt.get(target);
          const action = op.steps.find((x) => x.target === target && (x.name === 'restart_output' || x.name === 'reload_output'));
          if (action?.status === 'failed') { this.setStep(op, st.name, target, 'skipped', 'action failed'); changed = true; }
          else if (at) {
            const doc = await getNodeDoc(ctx, ctx.topo!.outputs.get(target)!.node);
            const ob = doc.observed?.outputs.find((o) => o.output === target);
            if (doc.observed && new Date(doc.observed.at).getTime() >= at - 1000 && ob?.loaded) { this.setStep(op, st.name, target, 'passed'); changed = true; }
          }
        }
      }
      if (changed) await this.save(op);
      if (op.steps.every((s) => s.status !== 'pending')) return;
      if (!op.steps.some((s) => s.status === 'pending' && !DEVICE_STEPS.has(s.name))) {
        // only device steps left: the dispatch promise ends this
        await sleep(250);
        if (op.steps.every((s) => s.status !== 'pending') || this.pendingFor(op.id) === 0) return;
        continue;
      }
      await sleep(250);
    }
  }

  private pendingFor(opId: string) {
    let n = 0;
    for (const p of this.pending.values()) if (p.op === opId) n++;
    return n;
  }

  private async storeCaptures(op: OpDoc, result: Record<string, unknown>) {
    const caps = (result.captures ?? []) as { output: string; width: number; height: number; taken_at: string; mime: string; data: string }[];
    const out: NonNullable<NonNullable<OperationT['result']>['captures']> = [];
    for (const c of caps) {
      if (!op.targets.includes(c.output)) continue;
      const id = newId('cap');
      await this.ctx.store.collection<Blob>('blobs').put({ _id: id, kind: 'capture', mime: c.mime, data: c.data, output: c.output, created_at: iso(this.ctx.clock()), expires_at: addMs(this.ctx.clock(), 7 * 86400000), readable_footprint: c.output });
      out.push({ output: c.output, id, width: c.width, height: c.height, taken_at: c.taken_at });
    }
    op.result = { ...(op.result ?? {}), captures: out };
  }

  private async runBundle(op: OpDoc, params: { from: string; to: string }) {
    const ctx = this.ctx;
    const output = op.targets[0]!;
    const info = ctx.topo!.outputs.get(output)!;
    const q = { from: params.from, to: params.to };
    const outEvents = await queryEvents(ctx, eventFilter({ ...q, output }, { console: true, readable: null }), undefined, 500);
    const nodeEvents = await queryEvents(ctx, eventFilter({ ...q, node: info.node }, { console: true, readable: null }), undefined, 500);
    const ops = await this.list({ target: output, since: params.from }, undefined, 100);
    const bundle = {
      output,
      window: params,
      generated_at: iso(ctx.clock()),
      output_state: await outputState(ctx, output),
      node_state: await nodeState(ctx, info.node),
      spec: await currentSpec(ctx, 'node', info.node),
      events: [...outEvents.items, ...nodeEvents.items.filter((e) => e.output !== output)].sort((a, b) => a.time.localeCompare(b.time)),
      operations: ops.items
    };
    const id = newId('bnd');
    await ctx.store.collection<Blob>('blobs').put({ _id: id, kind: 'bundle', mime: 'application/json', data: Buffer.from(JSON.stringify(bundle, null, 2)).toString('base64'), output, created_at: iso(ctx.clock()), expires_at: addMs(ctx.clock(), 30 * 86400000), readable_footprint: output });
    op.result = { bundle: id };
    this.setStep(op, 'bundle_ready', output, 'passed');
  }

  /** Room on: wake → wait for supervisors → panels on → inputs. Room off: blank → panels off → nodes off (07-site-bridge.md). */
  private async runRoomPower(op: OpDoc, power: 'on' | 'off') {
    const ctx = this.ctx;
    const t = ctx.topo!;
    const room = op.targets[0]!;
    const r = t.rooms.get(room)!;
    const site = r.site;
    // The room's runtime state changes first, until its next scheduled transition.
    const { holds } = await loadRuntime(ctx);
    const { from, to } = scheduleWindow(ctx.clock());
    const next = roomTransitions(t, room, holds, from, to).find((x) => x.at > iso(ctx.clock()));
    const override: Override = { _id: `room_power:${room}`, kind: 'room_power', target: room, value: power, by: op.requested_by.person ?? op.requested_by.via, reason: op.reason, created_at: iso(ctx.clock()), expires_at: next?.at ?? null };
    await ctx.store.collection<Override>('overrides').put(override);
    await this.hwm.rederive();
    const nodes = t.nodesOfRoom(room);
    const supervisorNodes = nodes.filter((n) => t.nodes.get(n)!.management === 'supervisor');
    const panels = r.panels.map((p) => p.id);
    let seq = 0;
    const bridgeStep = async (step: string, kind: OperationEnvelope['kind'], targets: string[], params: Record<string, unknown>) => {
      if (!targets.length) return this.setStep(op, step, room, 'skipped', 'nothing to do');
      const bridge = this.hwm.sessions.activeBridge(site);
      if (!bridge) return this.setStep(op, step, room, 'failed', 'no site bridge connected');
      this.setStep(op, step, room, 'pending', 'running');
      await this.save(op);
      const done = await this.dispatch(op, bridge, this.envelope(op, bridge.id, kind, targets, params, ++seq));
      const failed = !done || done.error || done.steps.some((s) => s.status === 'failed');
      const detail = !done ? 'no answer before the deadline' : done.error?.message ?? done.steps.filter((s) => s.status === 'failed').map((s) => `${(s as { target?: string }).target ?? ''} ${s.name}: ${s.detail ?? 'failed'}`).join('; ') ?? null;
      this.setStep(op, step, room, failed ? 'failed' : 'passed', failed ? detail : null);
    };
    const nodeStep = async (step: string, kind: 'blank' | 'node_off') => {
      const results = await Promise.all(
        supervisorNodes.map(async (n) => {
          const dev = this.hwm.sessions.nodes.get(n);
          if (!dev) return `${n}: not connected`;
          const done = await this.dispatch(op, dev, this.envelope(op, n, kind, t.outputsOfNode(n).map((o) => o.output), {}, ++seq));
          return !done || done.error ? `${n}: ${done?.error?.message ?? 'no answer'}` : null;
        })
      );
      const errs = results.filter(Boolean);
      const legacy = nodes.length - supervisorNodes.length;
      const note = legacy ? `${legacy} legacy node(s) not switched` : null;
      // A node that is already off counts as done for room off.
      this.setStep(op, step, room, errs.length && kind === 'blank' ? 'failed' : 'passed', [errs.join('; ') || null, note].filter(Boolean).join('; ') || null);
    };

    if (power === 'on') {
      await bridgeStep('wake_nodes', 'wake', nodes, { macs: Object.fromEntries(nodes.map((n) => [n, t.nodes.get(n)!.mac.toLowerCase()])), stagger_s: r.sequences.room_on.wake_stagger_s });
      await this.save(op);
      const until = Math.min(new Date(op.deadline).getTime(), ctx.clock().getTime() + r.sequences.room_on.wait_supervisors_s * 1000);
      const legacy = nodes.filter((n) => t.nodes.get(n)!.management === 'legacy');
      while (ctx.clock().getTime() < until) {
        const missing = supervisorNodes.filter((n) => !this.hwm.sessions.nodes.has(n));
        const legacyDown = [];
        for (const n of legacy) if (!(await getNodeDoc(ctx, n)).connected) legacyDown.push(n);
        if (!missing.length && !legacyDown.length) break;
        await sleep(500);
      }
      const missing = supervisorNodes.filter((n) => !this.hwm.sessions.nodes.has(n));
      this.setStep(op, 'supervisors_reported', room, missing.length ? 'failed' : 'passed', missing.length ? `not reporting: ${missing.join(', ')}` : null);
      await this.save(op);
      await bridgeStep('panels_on', 'panel_power', panels, { power: 'on', stagger_s: r.sequences.room_on.panel_stagger_s });
      await this.save(op);
      const input = r.sequences.room_on.input;
      if (!input) this.setStep(op, 'panel_inputs', room, 'skipped', 'no input in the room sequence');
      else await bridgeStep('panel_inputs', 'panel_input', panels.filter((p) => t.panel(p)!.inputs.includes(input)), { input });
    } else {
      if (r.sequences.room_off.blank_first) await nodeStep('blank_outputs', 'blank');
      else this.setStep(op, 'blank_outputs', room, 'skipped', 'not in the room sequence');
      await this.save(op);
      await bridgeStep('panels_off', 'panel_power', panels, { power: 'off', stagger_s: r.sequences.room_off.panel_stagger_s });
      await this.save(op);
      await nodeStep('nodes_off', 'node_off');
    }
  }

  /** Short-lived signed URL for a stored capture or bundle. */
  blobUrl(id: string, ttlS = 300): string {
    const exp = Math.floor(this.ctx.clock().getTime() / 1000) + ttlS;
    return `/api/v1/blobs/${id}?exp=${exp}&sig=${this.blobSig(id, exp)}`;
  }
  blobSig(id: string, exp: number) {
    const key = createHmac('sha256', 'blob-url').update(this.ctx.keys.privateKey.export({ type: 'pkcs8', format: 'der' })).digest();
    return createHmac('sha256', key).update(`${id}|${exp}`).digest('base64url');
  }
  async blob(id: string) {
    return this.ctx.store.collection<Blob>('blobs').get(id);
  }
}

function singleRef(fps: Footprint[]) {
  if (fps.length !== 1) return { site: fps[0]?.sites[0] };
  const fp = fps[0]!;
  switch (fp.kind) {
    case 'output':
      return { output: fp.id };
    case 'node':
      return { node: fp.id };
    case 'panel':
      return { panel: fp.id };
    case 'wall':
      return { wall: fp.id };
    case 'room':
      return { room: fp.id };
    default:
      return { site: fp.sites[0] };
  }
}

export function publicOp(d: OpDoc): OperationT {
  const { _id, deadline, idem, ...rest } = d;
  void _id;
  void deadline;
  void idem;
  return rest;
}
