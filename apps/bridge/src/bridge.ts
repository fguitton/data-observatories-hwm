// The site bridge. Holds no desired state of its own: it runs the last signed spec it was given.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import type { Server, ServerWebSocket } from 'bun';
import type { z } from 'zod';
import { createPanelDriver, sendWakeOnLan, type PanelDriver, type PanelStatus } from '@ove/drivers';
import { LegacyAdapter } from '@ove/legacy-adapter';
import {
  BridgeSpec, DeviceClient, MuxFrame, muxBinary, OperationEnvelope, verifyDocument,
  type ControllerMessage, type DeviceMessage, type ObservedPanel, type StepResult
} from '@ove/spec-schema';

export const BRIDGE_VERSION = '0.1.0';
const MISSED_WINDOW_MS = 10 * 60000;
const SEEN_KEYS_MAX = 1000;

type Spec = z.infer<typeof BridgeSpec>;
type Step = z.infer<typeof StepResult>;
type PanelRt = {
  panel: Spec['panels'][number];
  driver: PanelDriver;
  status: PanelStatus | null;
  reachable: boolean;
  /** The desired values last seen matching. A difference from the same desired value, not caused by us, is a manual change. */
  matched: { power: string | null; input: string | null };
  manualSince: string | null;
  lastPowerAt: number;
  lastInputAt: number;
};
type NodeWs = ServerWebSocket<{ sid: string; remote: string }>;

export type BridgeOptions = {
  id: string;
  privateKey: KeyObject;
  controllerKey: KeyObject;
  controllerUrl: string;
  /** Where nodes connect on the hardware network. Port 0 picks a free port. */
  listen: { hostname: string; port: number };
  stateDir: string;
  /** In a pair, the one holding the lease for panel control and schedule. Both carry transport. */
  active?: boolean;
  panelPollMs?: number;
  scheduleTickMs?: number;
  reportMs?: number;
  now?: () => Date;
  wake?: (mac: string) => Promise<void>;
  reachable?: (node: Spec['nodes'][number]) => Promise<boolean>;
  driverFactory?: typeof createPanelDriver;
  legacy?: { statusEveryMs?: number; reconcileEveryMs?: number };
};

export class Bridge {
  readonly client: DeviceClient;
  spec: Spec | null = null;
  server: Server<{ sid: string; remote: string }> | null = null;
  private streams = new Map<string, NodeWs>();
  private panels = new Map<string, PanelRt>();
  private reach = new Map<string, boolean>();
  private legacy: LegacyAdapter | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private seen: string[];
  private lastTransition: string;
  private started = Date.now();
  private polling = false;
  active: boolean;
  events: string[] = [];

  constructor(private o: BridgeOptions) {
    mkdirSync(o.stateDir, { recursive: true });
    this.active = o.active ?? true;
    this.seen = this.readJson<string[]>('seen-keys.json') ?? [];
    this.lastTransition = this.readJson<string>('last-transition.json') ?? this.iso();
    this.client = new DeviceClient({
      url: o.controllerUrl,
      kind: 'bridge',
      id: o.id,
      privateKey: o.privateKey,
      bootId: crypto.randomUUID(),
      version: BRIDGE_VERSION,
      cachedGeneration: () => this.spec?.generation ?? null,
      onMessage: (m) => this.onMessage(m),
      onFrame: (f) => this.onFrame(f),
      onConnected: (c) => {
        if (!c) for (const ws of this.streams.values()) ws.close(1013, 'controller link down'); // nodes play from cache and retry
        else void this.report();
      }
    });
  }

  private now() {
    return this.o.now?.() ?? new Date();
  }
  private iso(d = this.now()) {
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  get nodePort() {
    return this.server?.port ?? 0;
  }

  async start() {
    const cached = this.readJson<Spec>('bridge-spec.json');
    if (cached && this.valid(cached) === null) this.load(cached); // run the schedule and panels from cache with no controller
    this.server = Bun.serve<{ sid: string; remote: string }>({
      hostname: this.o.listen.hostname,
      port: this.o.listen.port,
      fetch: (req, server) => {
        const url = new URL(req.url);
        if (url.pathname !== '/node') return new Response('not found', { status: 404 });
        const remote = server.requestIP(req)?.address ?? 'unknown';
        if (!this.admit(remote)) return new Response('not admitted', { status: 403 });
        if (!this.client.connected) return new Response('controller unreachable', { status: 503 });
        return server.upgrade(req, { data: { sid: crypto.randomUUID(), remote } }) ? undefined : new Response('upgrade expected', { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.streams.set(ws.data.sid, ws);
          this.client.sendRaw(JSON.stringify({ t: 'open', sid: ws.data.sid, remote: ws.data.remote } satisfies MuxFrame));
        },
        message: (ws, msg) => {
          // Opaque: the bridge forwards node messages without parsing them; binary ones (frames) stay binary.
          if (typeof msg === 'string') this.client.sendRaw(JSON.stringify({ t: 'data', sid: ws.data.sid, data: msg } satisfies MuxFrame));
          else this.client.sendBytes(muxBinary(ws.data.sid, new Uint8Array(msg)));
        },
        close: (ws) => {
          if (this.streams.get(ws.data.sid) === ws) {
            this.streams.delete(ws.data.sid);
            this.client.sendRaw(JSON.stringify({ t: 'close', sid: ws.data.sid } satisfies MuxFrame));
          }
        }
      }
    });
    this.client.start();
    this.timers.push(setInterval(() => void this.pollPanels(), this.o.panelPollMs ?? 10000));
    this.timers.push(setInterval(() => void this.tickSchedule(), this.o.scheduleTickMs ?? 5000));
    this.timers.push(setInterval(() => void this.report(), this.o.reportMs ?? 10000));
  }

  async stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.client.stop();
    this.legacy?.stop();
    for (const p of this.panels.values()) await p.driver.close();
    this.server?.stop(true);
  }

  /** Admission: only nodes listed in the spec (by address where known). The controller still checks each node's key. */
  private admit(remote: string) {
    if (!this.spec) return false;
    const ips = this.spec.nodes.filter((n) => n.management === 'supervisor' && n.ip).map((n) => n.ip!);
    if (ips.length === 0) return true;
    const ok = ips.includes(remote) || ips.includes(remote.replace(/^::ffff:/, ''));
    if (!ok) this.event('warning', `refused a node connection from ${remote}: not in the spec`);
    return ok;
  }

  private valid(raw: unknown): string | null {
    const r = BridgeSpec.safeParse(raw);
    if (!r.success) return `schema: ${r.error.issues[0]?.message}`;
    if (r.data.bridge !== this.o.id) return 'spec is for another bridge';
    if (!verifyDocument(this.o.controllerKey, r.data)) return 'signature';
    return null;
  }

  private onMessage(m: ControllerMessage) {
    if (m.type === 'bridge_spec') {
      const problem = this.valid(m.spec);
      if (problem) return void this.client.send({ type: 'ack', generation: m.spec.generation ?? 0, fields: [{ field: problem.startsWith('schema') ? 'schema' : 'signature', status: 'failed', reason: problem }] });
      if (this.spec && m.spec.generation < this.spec.generation) return;
      this.load(m.spec);
      this.writeJson('bridge-spec.json', m.spec);
      this.client.send({ type: 'ack', generation: m.spec.generation, fields: [{ field: 'spec', status: 'applied' }] });
      void this.pollPanels().then(() => this.report());
    } else if (m.type === 'operation') void this.onOperation(m.envelope);
  }

  private onFrame(raw: Record<string, unknown>) {
    const f = MuxFrame.safeParse(raw);
    if (!f.success) return;
    const ws = this.streams.get(f.data.sid);
    if (!ws) return;
    if (f.data.t === 'data') ws.send(f.data.data);
    else if (f.data.t === 'close') {
      this.streams.delete(f.data.sid);
      ws.close(1008, f.data.reason?.slice(0, 120) ?? 'closed by controller');
    }
  }

  private load(spec: Spec) {
    this.spec = spec;
    const factory = this.o.driverFactory ?? createPanelDriver;
    for (const [id, p] of this.panels) {
      const next = spec.panels.find((x) => x.panel === id);
      if (!next || next.host !== p.panel.host || next.port !== p.panel.port || next.protocol !== p.panel.protocol || next.mdc_id !== p.panel.mdc_id || next.secret_ref !== p.panel.secret_ref) {
        void p.driver.close();
        this.panels.delete(id);
      } else p.panel = next;
    }
    for (const p of spec.panels) {
      if (this.panels.has(p.panel) || p.protocol === 'none') continue;
      let driver: PanelDriver;
      try {
        driver = factory({ protocol: p.protocol as 'mdc', host: p.host, port: p.port, mdc_id: p.mdc_id, password: p.secret_ref ? (spec.secrets[p.secret_ref] ?? null) : null });
      } catch (e) {
        driver = unsupportedDriver(p.protocol as 'mdc', (e as Error).message);
      }
      this.panels.set(p.panel, { panel: p, driver, status: null, reachable: false, matched: { power: null, input: null }, manualSince: null, lastPowerAt: 0, lastInputAt: 0 });
    }
    const hasLegacy = spec.nodes.some((n) => n.management === 'legacy');
    if (hasLegacy) {
      this.legacy ??= new LegacyAdapter({ ...this.o.legacy, now: this.o.now, onEvent: (e) => this.event(e.level, `${e.node}: ${e.message}`, { node: e.node }) });
      this.legacy.update(spec);
      this.legacy.start();
    } else if (this.legacy) {
      this.legacy.stop(); // the spec stopped loading the adapter (10-transition.md §4)
      this.legacy = null;
    }
  }

  // ── panels ──

  /** What a room's panels should be now: an override, else the latest scheduled transition. */
  desiredPower(p: Spec['panels'][number]): 'on' | 'off' | null {
    if (p.desired.power !== 'schedule') return p.desired.power;
    const now = this.iso();
    const last = this.spec?.schedule.transitions.filter((t) => t.room === p.room && t.at <= now).at(-1);
    return last ? (last.action === 'room_on' ? 'on' : 'off') : null;
  }

  private graceUntil(rt: PanelRt): number {
    const g = this.spec?.manual_change_grace[rt.panel.room] ?? 'PT4H';
    const since = new Date(rt.manualSince!).getTime();
    if (g === 'until_next_transition') {
      const next = this.spec?.schedule.transitions.find((t) => t.room === rt.panel.room && t.at > rt.manualSince!);
      return next ? new Date(next.at).getTime() : Infinity;
    }
    const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(g);
    return since + (m ? ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000 : 4 * 3600000);
  }

  async pollPanels() {
    if (this.polling || !this.spec) return;
    this.polling = true;
    try {
      await Promise.all([...this.panels.values()].map((rt) => this.pollPanel(rt)));
      const nodes = this.spec?.nodes ?? [];
      const results = await Promise.all(nodes.map((n) => (this.o.reachable ?? defaultReachable)(n).catch(() => false)));
      nodes.forEach((n, i) => this.reach.set(n.node, results[i] ?? false));
    } finally {
      this.polling = false;
    }
  }

  private async pollPanel(rt: PanelRt) {
    try {
      rt.status = await rt.driver.status();
      if (!rt.reachable) this.event('info', `panel ${rt.panel.panel} reachable`, { panel: rt.panel.panel });
      rt.reachable = true;
    } catch (e) {
      if (rt.reachable) this.event('warning', `panel ${rt.panel.panel} unreachable: ${(e as Error).message}`, { panel: rt.panel.panel });
      rt.reachable = false;
      return;
    }
    if (!this.active || rt.panel.out_of_service) return;
    const s = rt.status;
    const power = this.desiredPower(rt.panel);
    const input = rt.panel.desired.input;
    const now = Date.now();
    // Our own command is settling until the panel first reports the value it asked for.
    if (power && s.power === power) rt.lastPowerAt = 0;
    if (input && s.power === 'on' && s.input === input) rt.lastInputAt = 0;
    const recentPower = now - rt.lastPowerAt < 30000; // warming and cooling take time
    const recentInput = now - rt.lastInputAt < 5000;
    const powerOk = !power || s.power === power || (power === 'on' && s.power === 'warming') || (power === 'off' && ['standby', 'cooling'].includes(s.power));
    const inputOk = !input || s.power !== 'on' || s.input === null || s.input === input;
    // A difference after we saw the panel match, not caused by our own command, is a manual change:
    // leave it for the room's grace period (Q7), then restore.
    const powerChanged = !powerOk && !!power && rt.matched.power === power && !recentPower;
    const inputChanged = !inputOk && !!input && rt.matched.input === input && !recentInput;
    if (!rt.manualSince && (powerChanged || inputChanged)) {
      rt.manualSince = this.iso();
      this.event('info', `manual change on ${rt.panel.panel}: power ${s.power}, input ${s.input}`, { panel: rt.panel.panel });
    }
    if (powerOk && inputOk) rt.manualSince = null;
    rt.matched = { power: powerOk ? power : recentPower ? rt.matched.power : null, input: inputOk && s.power === 'on' ? input : recentInput || s.power !== 'on' ? rt.matched.input : null };
    if (rt.manualSince && now < this.graceUntil(rt)) return;
    try {
      const restored = rt.manualSince ? ' (grace over)' : '';
      if (!powerOk && power && !recentPower) {
        rt.lastPowerAt = now;
        await rt.driver.setPower(power);
        this.event('info', `panel ${rt.panel.panel} power → ${power}${restored}`, { panel: rt.panel.panel });
        rt.manualSince = null;
      } else if (powerOk && !inputOk && input && !recentInput) {
        rt.lastInputAt = now;
        await rt.driver.setInput(input);
        this.event('info', `panel ${rt.panel.panel} input → ${input}${restored}`, { panel: rt.panel.panel });
        rt.manualSince = null;
      }
    } catch (e) {
      this.event('error', `panel ${rt.panel.panel}: ${(e as Error).message}`, { panel: rt.panel.panel });
    }
  }

  // ── schedule: the bridge runs it itself, so walls switch with no controller ──

  async tickSchedule() {
    if (!this.spec || !this.active) return;
    const now = this.now().getTime();
    const due = this.spec.schedule.transitions.filter((t) => t.at > this.lastTransition && new Date(t.at).getTime() <= now);
    for (const t of due) {
      this.lastTransition = t.at;
      this.writeJson('last-transition.json', t.at);
      if (now - new Date(t.at).getTime() > MISSED_WINDOW_MS) {
        this.event('error', `missed ${t.action} for ${t.room} at ${t.at}`);
        continue;
      }
      await this.runSequence(t.room, t.action === 'room_on' ? 'on' : 'off', `schedule ${t.at}`);
    }
  }

  /** Room on: wake (staggered) → panels on (staggered) → inputs. Room off: panels off. Nodes are switched off by the controller through their supervisors. */
  async runSequence(room: string, power: 'on' | 'off', why: string): Promise<Step[]> {
    const seq = this.spec?.sequences.find((s) => s.room === room);
    if (!seq) return [];
    const steps: Step[] = [];
    for (const rt of this.panels.values()) if (rt.panel.room === room) {
      rt.manualSince = null;
      rt.matched = { power: null, input: null };
    }
    this.event('info', `room ${room} ${power} (${why})`);
    if (power === 'on') {
      for (const n of seq.nodes) {
        await this.wake(n.mac).catch(() => {});
        await sleep(seq.room_on.wake_stagger_s * 1000);
      }
      steps.push(...(await this.panelPower(seq.panels, 'on', seq.room_on.panel_stagger_s)));
      if (seq.room_on.input) steps.push(...(await this.panelInput(seq.panels, seq.room_on.input)));
    } else steps.push(...(await this.panelPower(seq.panels, 'off', seq.room_off.panel_stagger_s)));
    return steps;
  }

  private wake(mac: string) {
    return this.o.wake ? this.o.wake(mac) : sendWakeOnLan(mac);
  }

  private async panelPower(ids: string[], power: 'on' | 'off', staggerS: number, verifyMs = 60000): Promise<Step[]> {
    const steps: Step[] = [];
    for (const id of ids) {
      const rt = this.panels.get(id);
      if (!rt) {
        steps.push({ name: 'panel_power', status: 'failed', at: this.iso(), detail: 'unknown panel', target: id });
        continue;
      }
      try {
        rt.lastPowerAt = Date.now();
        await rt.driver.setPower(power);
        steps.push({ name: 'panel_power', status: 'passed', at: this.iso(), target: id });
      } catch (e) {
        steps.push({ name: 'panel_power', status: 'failed', at: this.iso(), detail: (e as Error).message, target: id }, { name: 'panel_power_matches', status: 'skipped', at: this.iso(), target: id });
        continue;
      }
      if (staggerS) await sleep(staggerS * 1000);
    }
    // verify, allowing for warming and cooling
    const pending = ids.filter((id) => steps.some((s) => s.target === id && s.name === 'panel_power' && s.status === 'passed'));
    const deadline = Date.now() + verifyMs;
    const ok = new Set<string>();
    while (ok.size < pending.length && Date.now() < deadline) {
      for (const id of pending) {
        if (ok.has(id)) continue;
        const st = await this.panels.get(id)!.driver.status().catch(() => null);
        if (st && (st.power === power || (power === 'off' && st.power === 'standby'))) ok.add(id);
      }
      if (ok.size < pending.length) await sleep(500);
    }
    for (const id of pending) steps.push({ name: 'panel_power_matches', status: ok.has(id) ? 'passed' : 'failed', at: this.iso(), detail: ok.has(id) ? null : `still not ${power}`, target: id });
    return steps;
  }

  private async panelInput(ids: string[], input: string): Promise<Step[]> {
    const steps: Step[] = [];
    for (const id of ids) {
      const rt = this.panels.get(id);
      try {
        if (!rt) throw new Error('unknown panel');
        rt.lastInputAt = Date.now();
        await rt.driver.setInput(input);
        steps.push({ name: 'panel_input', status: 'passed', at: this.iso(), target: id });
        const st = await rt.driver.status();
        steps.push({ name: 'panel_input_matches', status: st.input === input ? 'passed' : 'failed', at: this.iso(), detail: st.input === input ? null : `reports ${st.input}`, target: id });
      } catch (e) {
        steps.push({ name: 'panel_input', status: 'failed', at: this.iso(), detail: (e as Error).message, target: id }, { name: 'panel_input_matches', status: 'skipped', at: this.iso(), target: id });
      }
    }
    return steps;
  }

  // ── operations ──

  private async onOperation(raw: unknown) {
    const parsed = OperationEnvelope.safeParse(raw);
    if (!parsed.success) return;
    const env = parsed.data;
    const reply = (steps: Step[], extra: { result?: Record<string, unknown> | null; error?: { code: string; message: string } | null } = {}) =>
      this.client.send({ type: 'op_update', op_id: env.op_id, done: true, steps, ...extra } satisfies DeviceMessage);
    if (!verifyDocument(this.o.controllerKey, env)) return reply([], { error: { code: 'signature', message: 'operation signature does not verify' } });
    if (env.audience !== this.o.id) return reply([], { error: { code: 'audience', message: 'operation is for another device' } });
    if (env.deadline < this.iso()) return reply([], { error: { code: 'deadline_exceeded', message: 'deadline already passed' } });
    if (this.seen.includes(env.idempotency_key)) return reply([], { error: { code: 'duplicate', message: 'idempotency key already used' } });
    this.seen.push(env.idempotency_key);
    if (this.seen.length > SEEN_KEYS_MAX) this.seen = this.seen.slice(-SEEN_KEYS_MAX);
    this.writeJson('seen-keys.json', this.seen);
    const spec = this.spec;
    if (!spec) return reply([], { error: { code: 'no_spec', message: 'bridge has no spec' } });
    const deadlineMs = new Date(env.deadline).getTime() - this.now().getTime();
    switch (env.kind) {
      case 'wake': {
        const macs = (env.params.macs ?? {}) as Record<string, string>;
        const stagger = Number(env.params.stagger_s ?? 0);
        const steps: Step[] = [];
        for (const node of env.targets) {
          const n = spec.nodes.find((x) => x.node === node);
          const mac = n?.mac ?? macs[node];
          if (!mac) {
            steps.push({ name: 'wake', status: 'failed', at: this.iso(), detail: 'unknown node', target: node });
            continue;
          }
          try {
            await this.wake(mac);
            steps.push({ name: 'wake', status: 'passed', at: this.iso(), target: node });
          } catch (e) {
            steps.push({ name: 'wake', status: 'failed', at: this.iso(), detail: (e as Error).message, target: node });
          }
          if (stagger) await sleep(stagger * 1000);
        }
        // node_reachable: the bridge's own check (ARP/ICMP), not a switch port (G1)
        const until = Date.now() + Math.min(Math.max(0, deadlineMs - 5000), 120000);
        const reached = new Set<string>();
        while (Date.now() < until && reached.size < env.targets.length) {
          for (const node of env.targets) {
            const n = spec.nodes.find((x) => x.node === node);
            if (n && !reached.has(node) && (await (this.o.reachable ?? defaultReachable)(n).catch(() => false))) reached.add(node);
          }
          if (reached.size < env.targets.length) await sleep(500);
        }
        for (const node of env.targets) steps.push({ name: 'node_reachable', status: reached.has(node) ? 'passed' : 'failed', at: this.iso(), detail: reached.has(node) ? 'node answers on the network' : 'no answer on the network', target: node });
        return reply(steps);
      }
      case 'panel_power':
        if (!this.active) return reply([], { error: { code: 'standby', message: 'this bridge does not hold the panel lease' } });
        return reply(await this.panelPower(env.targets, env.params.power === 'on' ? 'on' : 'off', Number(env.params.stagger_s ?? 0), Math.min(60000, Math.max(0, deadlineMs - 2000))));
      case 'panel_input':
        if (!this.active) return reply([], { error: { code: 'standby', message: 'this bridge does not hold the panel lease' } });
        return reply(await this.panelInput(env.targets, String(env.params.input)));
      case 'reboot':
      case 'restart_output':
      case 'reload_output':
      case 'capture':
      case 'identify': {
        if (!this.legacy) return reply([], { error: { code: 'unsupported', message: 'no legacy nodes on this bridge' } });
        const r = await this.legacy.run(env);
        return reply(r.steps, { result: r.result });
      }
      default:
        return reply([], { error: { code: 'unsupported', message: `${env.kind} is not run by a bridge` } });
    }
  }

  // ── reporting ──

  async report() {
    if (!this.client.connected) return;
    const panels: z.infer<typeof ObservedPanel>[] = this.active
      ? [...this.panels.values()].map((rt) => ({
          panel: rt.panel.panel,
          reachable: rt.reachable,
          power: rt.reachable ? (rt.status?.power ?? 'unknown') : 'unknown',
          input: rt.reachable ? (rt.status?.input ?? null) : null,
          temp_c: rt.reachable ? (rt.status?.temp_c ?? null) : null,
          errors: rt.reachable ? (rt.status?.errors ?? []) : ['unreachable'],
          manual_change_since: rt.manualSince
        }))
      : [];
    this.client.send({
      type: 'observed_bridge',
      observed: {
        at: this.iso(),
        version: BRIDGE_VERSION,
        uptime_s: Math.floor((Date.now() - this.started) / 1000),
        wan_ok: this.client.connected,
        buffer_bytes: 0,
        active: this.active,
        panels,
        nodes: (this.spec?.nodes ?? []).map((n) => ({ node: n.node, reachable: this.reach.get(n.node) ?? false })),
        legacy: this.legacy?.observed() ?? []
      }
    });
  }

  async pollLegacy() {
    await this.legacy?.poll();
  }

  private event(level: 'info' | 'warning' | 'error', message: string, ref: { panel?: string; node?: string } = {}) {
    this.events.push(message);
    if (this.events.length > 500) this.events.shift();
    this.client.send({ type: 'event', source: ref.panel ? 'panel' : 'bridge', level, message, panel: ref.panel ?? null, node: ref.node ?? null, time: this.iso() });
  }

  private readJson<T>(name: string): T | null {
    const p = join(this.o.stateDir, name);
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as T;
    } catch {
      return null;
    }
  }
  private writeJson(name: string, v: unknown) {
    const p = join(this.o.stateDir, name);
    writeFileSync(p + '.tmp', JSON.stringify(v));
    renameSync(p + '.tmp', p);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function defaultReachable(n: { ip: string | null }): Promise<boolean> {
  if (!n.ip) return false;
  // -W is seconds on Linux and milliseconds on macOS; the kill below bounds both.
  const p = Bun.spawn(['ping', '-c', '1', '-W', process.platform === 'darwin' ? '1000' : '1', n.ip], { stdout: 'ignore', stderr: 'ignore' });
  const timer = setTimeout(() => p.kill(), 2000);
  try {
    return (await p.exited) === 0;
  } finally {
    clearTimeout(timer);
  }
}

function unsupportedDriver(protocol: 'mdc', reason: string): PanelDriver {
  const fail = async (): Promise<never> => {
    throw new Error(reason);
  };
  return { protocol, status: fail, setPower: fail, setInput: fail, close: async () => {} };
}
