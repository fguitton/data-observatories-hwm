// The node supervisor (06-node-and-supervisor.md): one session, the signed spec, observed state, operations, telemetry.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import type { MachineFacts } from '@ove/facility-api';
import type { z } from 'zod';
import {
  canonicalJson, DeviceClient, encodeBinary, enrolmentCode, fingerprint, frameProblem, NodeSpec, OperationEnvelope, parseContextMarker, publicFromPrivate, RateLimiter, redactMessage, signDocument, verifyDocument,
  type ControllerMessage, type FieldAck, type FrameHeader, type NodeSpecOutput, type StepResult, type TelemetryBatch, type TelemetryRecord
} from '@ove/spec-schema';
import { TelemetryBuffer } from './buffer';
import { downscale, encodeJpeg, FrameWatcher, thumbOf, type EncodedImage, type FrameOptions, type Raster } from './frames';
import type { Platform, RawRecord } from './platform/types';

export const SUPERVISOR_VERSION = '0.1.0';
const LEVELS = ['debug', 'info', 'warning', 'error', 'critical'] as const;
const SEEN_KEYS_MAX = 1000;

export type SupervisorOptions = {
  id: string;
  privateKey: KeyObject;
  /** The controller's spec-signing public key, pinned in the image. */
  controllerKey: KeyObject;
  /** The session endpoint: the site bridge's node port, or the controller's `/device` in a lab. */
  url: string;
  /** Telemetry intake (ingest service), or null to keep buffering. */
  ingestUrl: string | null;
  platform: Platform;
  stateDir: string;
  observeIntervalMs?: number;
  shipIntervalMs?: number;
  /** Live frames (frames.ts); false turns them off. */
  frames?: FrameOptions | false;
  bootId?: string;
  now?: () => Date;
};

type Spec = z.infer<typeof NodeSpec>;
type Step = z.infer<typeof StepResult>;

export class Supervisor {
  readonly client: DeviceClient;
  spec: Spec | null = null;
  bootId: string;
  private buffer: TelemetryBuffer;
  private limiter: RateLimiter;
  private seq = 0;
  private context = new Map<string, Record<string, string>>();
  private seen: string[] = [];
  private results = new Map<string, unknown>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private lastMetrics: { clock_offset_ms: number | null } = { clock_offset_ms: null };
  private shipping = false;
  private applying: Promise<void> = Promise.resolve();
  enrolled = true;
  private stopped = false;
  private frames: FrameWatcher | null;
  private framing = false;
  /** Outputs someone is watching, until when (this node's clock): they also get full-size frames. */
  private watches = new Map<string, number>();
  private previewAt = new Map<string, number>();

  constructor(private o: SupervisorOptions) {
    mkdirSync(o.stateDir, { recursive: true });
    this.bootId = o.bootId ?? crypto.randomUUID();
    this.buffer = new TelemetryBuffer(join(o.stateDir, 'telemetry.sqlite'), 500 * 1024 * 1024, 7 * 86400000);
    this.limiter = new RateLimiter(50);
    this.seen = this.readJson<string[]>('seen-keys.json') ?? [];
    this.client = new DeviceClient({
      url: o.url,
      kind: 'node',
      id: o.id,
      privateKey: o.privateKey,
      bootId: this.bootId,
      version: SUPERVISOR_VERSION,
      cachedGeneration: () => this.spec?.generation ?? null,
      facts: () => this.facts(),
      onMessage: (m) => this.onMessage(m),
      onConnected: (c) => {
        // watches belong to the session: the controller sends them again after a reconnect
        this.watches.clear();
        if (!c) return;
        // the controller may have restarted and lost its frames: send every output's picture again
        this.frames?.reset();
        this.previewAt.clear();
        void this.report();
      }
    });
    o.platform.onRecord((r) => this.record(r));
    this.frames = o.frames === false ? null : new FrameWatcher(o.frames);
  }

  private now() {
    return this.o.now?.() ?? new Date();
  }
  private iso() {
    return this.now().toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  /** The machine's facts, sent with every hello; a platform that cannot tell sends none. */
  private facts(): MachineFacts | null {
    try {
      return this.o.platform.facts();
    } catch (e) {
      console.error('[supervisor] machine facts:', e);
      return null;
    }
  }
  get fingerprint() {
    return fingerprint(publicFromPrivate(this.o.privateKey));
  }

  /** Cold start (04-desired-state.md): play from a valid cached spec at once; otherwise show Not enrolled. */
  async start() {
    const cached = this.readJson<Spec>('spec.json');
    const valid = cached && this.validSpec(cached) === null;
    if (valid) {
      this.spec = cached;
      this.applyLimits(cached);
      await this.o.platform.apply(cached, null);
    } else {
      this.enrolled = false;
      await this.o.platform.showNotEnrolled({ node: this.o.id, code: enrolmentCode(this.fingerprint), serial: this.o.platform.serial, mac: this.o.platform.mac, fingerprint: this.fingerprint });
      if (cached) this.record({ source: 'kernel', level: 'error', message: 'cached spec failed its signature or schema check; treated as none', connector: null });
    }
    this.client.start();
    this.timers.push(setInterval(() => void this.report(), this.o.observeIntervalMs ?? 10000));
    this.timers.push(setInterval(() => void this.ship(), this.o.shipIntervalMs ?? 5000));
    if (this.frames) this.timers.push(setInterval(() => void this.captureFrames(), this.frames.opts.watchIntervalMs));
  }

  /**
   * Captures the outputs and sends a frame when one changed enough since the last frame sent, or a short
   * confirmation when it has not for a while. Every output is checked every `intervalMs`; a watched one every
   * `watchIntervalMs`, and it also gets a full-size frame whenever it changed. Nothing is captured while the session
   * is down; on reconnect every output is sent again. One pass at a time: a slow capture delays the next pass.
   */
  async captureFrames() {
    const w = this.frames;
    if (!w || this.framing || this.stopped || !this.spec || !this.client.connected) return;
    this.framing = true;
    try {
      for (const o of this.spec.outputs) {
        if (this.stopped || !this.client.connected) return;
        if (!o.enabled) {
          w.forget(o.output);
          w.forget(`${o.output}#full`);
          continue;
        }
        const now = this.now().getTime();
        const watched = (this.watches.get(o.output) ?? 0) > now;
        if (!watched && now - (this.previewAt.get(o.output) ?? 0) < w.opts.intervalMs - 50) continue;
        this.previewAt.set(o.output, now);
        let raster: Raster;
        try {
          raster = await this.o.platform.screen(o);
        } catch {
          continue; // nothing on screen to capture; the controller marks the frame stale
        }
        const thumb = thumbOf(raster);
        const d = w.decide(o.output, thumb, now);
        if (d.action === 'send') this.sendFrame(o, 'preview', encodeJpeg(downscale(raster, w.opts.maxW, w.opts.maxH), 70), d.change);
        else if (d.action === 'confirm') this.client.send({ type: 'frame_unchanged', output: o.output, checked_at: this.iso() });
        if (!watched) continue;
        // the full-size frame follows the same comparison, and comes from the same grab
        const full = w.decide(`${o.output}#full`, thumb, now);
        if (full.action !== 'send') continue;
        const [mw, mh] = this.fullSize(o);
        this.sendFrame(o, 'full', encodeJpeg(downscale(raster, mw, mh), 80), full.change);
      }
    } finally {
      this.framing = false;
    }
  }

  /** The output's own resolution (rotated outputs are portrait), within the configured limit. */
  private fullSize(o: NodeSpecOutput): [number, number] {
    const m = /^(\d+)x(\d+)/.exec(o.mode);
    let [mw, mh] = m ? [Number(m[1]), Number(m[2])] : [1920, 1080];
    if (o.rotation === 90 || o.rotation === 270) [mw, mh] = [mh, mw];
    const k = Math.min(1, this.frames!.opts.fullMaxW / mw, this.frames!.opts.fullMaxH / mh);
    return [Math.round(mw * k), Math.round(mh * k)];
  }

  /** Images go as binary messages: a JSON header and the raw bytes, without base64. */
  private sendFrame(o: NodeSpecOutput, size: FrameHeader['size'], f: EncodedImage, change: number) {
    const header: FrameHeader = { type: 'frame', output: o.output, size, taken_at: this.iso(), mime: f.mime, width: f.width, height: f.height, change };
    const body = f.data;
    const problem = frameProblem(header, body.length);
    if (problem) {
      this.frames!.forget(size === 'full' ? `${o.output}#full` : o.output);
      this.record({ source: 'kernel', level: 'warning', message: `frame not sent: ${problem}`, connector: o.connector });
      return;
    }
    this.client.sendBytes(encodeBinary(header, body));
  }

  /** The controller's list of watched outputs replaces the last one; a newly watched output sends a full frame at once. */
  private onWatch(list: { output: string; for_ms: number }[]) {
    const now = this.now().getTime();
    const next = new Map<string, number>();
    for (const { output, for_ms } of list) if (this.spec?.outputs.some((o) => o.output === output)) next.set(output, now + for_ms);
    for (const output of next.keys()) if (!((this.watches.get(output) ?? 0) > now)) this.frames?.forget(`${output}#full`);
    this.watches = next;
    if (next.size) void this.captureFrames();
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.client.stop();
    this.buffer.close();
  }

  /** Simulated or real reboot: a new boot ID and a fresh session. */
  restartSession(bootId = crypto.randomUUID()) {
    this.bootId = bootId;
    this.client.setBootId(bootId);
    this.client.reconnect();
  }

  /** A cold boot in the simulator: outputs start from the cached spec before the session returns. */
  async coldBoot(bootId = crypto.randomUUID()) {
    if (this.spec) await this.o.platform.apply(this.spec, null);
    this.bootId = bootId;
    this.client.setBootId(bootId);
    if (this.client.connected) this.client.reconnect();
    else this.client.start();
  }

  private validSpec(raw: unknown): string | null {
    const r = NodeSpec.safeParse(raw);
    if (!r.success) return `schema: ${r.error.issues[0]?.message}`;
    if (r.data.node !== this.o.id) return 'spec is for another node';
    if (!verifyDocument(this.o.controllerKey, r.data)) return 'signature';
    return null;
  }

  private applyLimits(spec: Spec) {
    this.buffer.setLimits(spec.telemetry.buffer_max_mb * 1024 * 1024, spec.telemetry.buffer_max_days * 86400000);
    this.limiter = new RateLimiter(spec.supervisor.rate_per_output);
  }

  private onMessage(m: ControllerMessage) {
    if (m.type === 'node_spec') this.applying = this.applying.then(() => this.onSpec(m.spec)).catch((e) => console.error('[supervisor] spec', e));
    else if (m.type === 'operation') void this.onOperation(m.envelope);
    else if (m.type === 'frame_watch') this.onWatch(m.outputs);
    else if (m.type === 'reject') console.error(`[supervisor] controller rejected the session: ${m.reason}`);
  }

  private async onSpec(raw: Spec) {
    const problem = this.validSpec(raw);
    const generation = typeof raw?.generation === 'number' ? raw.generation : 0;
    if (problem) {
      this.client.send({ type: 'ack', generation, fields: [{ field: problem.startsWith('schema') ? 'schema' : 'signature', status: 'failed', reason: problem }] });
      return;
    }
    if (this.spec && raw.generation < this.spec.generation) return; // older than what we run
    if (this.spec && raw.generation === this.spec.generation && canonicalJson(raw) === canonicalJson(this.spec) && this.enrolled) {
      this.client.send({ type: 'ack', generation, fields: [{ field: 'spec', status: 'applied' }] });
      return void this.report();
    }
    const previous = this.spec;
    let acks: z.infer<typeof FieldAck>[];
    try {
      acks = await this.o.platform.apply(raw, previous);
    } catch (e) {
      acks = [{ field: 'spec', status: 'failed', reason: (e as Error).message }];
    }
    const ok = acks.every((a) => a.status === 'applied');
    if (ok) {
      this.spec = raw;
      this.enrolled = true;
      this.applyLimits(raw);
      this.writeJson('spec.json', raw); // last-known-good only after success
    } else if (previous) {
      await this.o.platform.apply(previous, raw).catch(() => {});
    }
    this.client.send({ type: 'ack', generation, fields: acks });
    await this.report();
  }

  async report() {
    if (!this.spec || !this.client.connected) return;
    const p = this.o.platform;
    const m = await p.metrics();
    this.lastMetrics = m;
    const outputs = (await p.outputs(this.spec)).map((o) => ({ ...o, annotations: (this.context.has(o.output) ? { 'vizzy-context': this.context.get(o.output)! } : {}) as Record<string, Record<string, string>> }));
    this.client.send({ type: 'observed_node', observed: { at: this.iso(), boot_id: this.bootId, image_version: p.imageVersion(), policy_hash: p.policyHash(), ...m, outputs } });
  }

  // ── operations ──

  private async onOperation(raw: unknown) {
    const parsed = OperationEnvelope.safeParse(raw);
    if (!parsed.success) return;
    const env = parsed.data;
    const reply = (steps: Step[], done: boolean, extra: { result?: Record<string, unknown> | null; error?: { code: string; message: string } | null } = {}) =>
      this.client.send({ type: 'op_update', op_id: env.op_id, done, steps, ...extra });
    if (!verifyDocument(this.o.controllerKey, env)) return reply([], true, { error: { code: 'signature', message: 'operation signature does not verify' } });
    if (env.audience !== this.o.id) return reply([], true, { error: { code: 'audience', message: 'operation is for another device' } });
    if (env.deadline < this.iso()) return reply([], true, { error: { code: 'deadline_exceeded', message: 'deadline already passed' } });
    if (this.seen.includes(env.idempotency_key)) {
      const prev = this.results.get(env.idempotency_key) as Parameters<typeof reply> | undefined;
      return prev ? reply(...prev) : reply([], true, { error: { code: 'duplicate', message: 'idempotency key already used' } });
    }
    this.seen.push(env.idempotency_key);
    if (this.seen.length > SEEN_KEYS_MAX) this.seen = this.seen.slice(-SEEN_KEYS_MAX);
    this.writeJson('seen-keys.json', this.seen);
    const spec = this.spec;
    if (!spec) return reply([], true, { error: { code: 'not_enrolled', message: 'no spec' } });

    const p = this.o.platform;
    const at = () => this.iso();
    const steps: Step[] = [];
    const result: Record<string, unknown> = {};
    const outputsFor = (targets: string[]) => targets.map((t) => spec.outputs.find((o) => o.output === t)).filter((o): o is Spec['outputs'][number] => !!o);
    const per = async (name: string, fn: (o: Spec['outputs'][number]) => Promise<void>) => {
      for (const t of env.targets) {
        const o = spec.outputs.find((x) => x.output === t);
        if (!o) {
          steps.push({ name, status: 'failed', at: at(), detail: 'not an output of this node', target: t });
          continue;
        }
        try {
          await fn(o);
          steps.push({ name, status: 'passed', at: at(), target: t });
        } catch (e) {
          steps.push({ name, status: 'failed', at: at(), detail: (e as Error).message, target: t });
        }
      }
    };
    switch (env.kind) {
      case 'reboot':
      case 'node_off': {
        if (!env.targets.includes(this.o.id) && env.kind === 'reboot') return reply([{ name: 'reboot', status: 'failed', at: at(), detail: 'wrong node', target: env.targets[0] }], true);
        const s: Step[] = [{ name: env.kind === 'reboot' ? 'reboot' : 'node_off', status: 'passed', at: at(), target: env.kind === 'reboot' ? this.o.id : null }];
        this.results.set(env.idempotency_key, [s, true]);
        reply(s, true);
        await this.ship();
        setTimeout(() => void (env.kind === 'reboot' ? p.reboot() : p.powerOff()), 200);
        return;
      }
      case 'restart_output':
        await per('restart_output', (o) => p.restartOutput(o));
        break;
      case 'reload_output':
        await per('reload_output', (o) => p.reloadOutput(o));
        break;
      case 'identify':
        await per('identify', (o) => p.identify(o, Number(env.params.seconds ?? 30)));
        break;
      case 'blank':
        await per('blank', (o) => p.blank(o));
        break;
      case 'capture': {
        const [mw, mh] = spec.supervisor.capture_max.split('x').map(Number) as [number, number];
        const w = Math.min(Number(env.params.max_w ?? 480), mw);
        const h = Math.min(Number(env.params.max_h ?? 270), mh);
        const caps: unknown[] = [];
        for (const o of outputsFor(env.targets)) {
          try {
            const c = await p.capture(o, w, h);
            caps.push({ output: o.output, taken_at: at(), ...c });
            steps.push({ name: 'capture', status: 'passed', at: at(), target: o.output }, { name: 'uploaded', status: 'passed', at: at(), target: o.output });
          } catch (e) {
            steps.push({ name: 'capture', status: 'failed', at: at(), detail: (e as Error).message, target: o.output }, { name: 'uploaded', status: 'skipped', at: at(), target: o.output });
          }
        }
        result.captures = caps;
        break;
      }
      default:
        return reply([], true, { error: { code: 'unsupported', message: `${env.kind} is not run by a supervisor` } });
    }
    this.results.set(env.idempotency_key, [steps, true, { result }]);
    reply(steps, true, { result });
    setTimeout(() => void this.report(), 300);
  }

  // ── telemetry ──

  private record(r: RawRecord) {
    if (this.stopped) return;
    const spec = this.spec;
    const out = spec?.outputs.find((o) => o.connector === r.connector) ?? null;
    const key = out?.output ?? r.connector ?? '_host';
    if (r.source === 'console') {
      const ctx = parseContextMarker(r.message);
      if (ctx && out) {
        this.context.set(out.output, ctx); // opaque: kept and stamped, never interpreted
        return;
      }
      const min = spec?.supervisor.console_min_level ?? 'warning';
      if (LEVELS.indexOf(r.level) < LEVELS.indexOf(min)) return;
    }
    if (!this.limiter.take(key)) {
      this.buffer.addDropped(1);
      return;
    }
    const rec: TelemetryRecord = {
      time: r.time ?? this.iso(),
      source: r.source,
      level: r.level,
      message: redactMessage(r.message, spec?.telemetry.query_allowlist ?? ['w', 'c', 'r']),
      node: this.o.id,
      output: out?.output ?? null,
      connector: r.connector,
      panel: null,
      spec_generation: spec?.generation ?? null,
      annotations: out && this.context.has(out.output) ? { 'vizzy-context': this.context.get(out.output)! } : {},
      boot_id: this.bootId,
      seq: ++this.seq,
      clock_offset_ms: this.lastMetrics.clock_offset_ms
    };
    this.buffer.push(rec);
  }

  /** Ship buffered telemetry in signed batches. Records leave the buffer only when the ingest service accepts them. */
  async ship() {
    if (!this.o.ingestUrl || this.shipping || this.stopped) return;
    this.shipping = true;
    try {
      for (let i = 0; i < 20; i++) {
        const { ids, records } = this.buffer.peek(500);
        const dropped = this.buffer.dropped;
        if (!records.length && !dropped) return;
        const batch: TelemetryBatch = signDocument(this.o.privateKey, { producer: this.o.id, producer_kind: 'node' as const, sent_at: this.iso(), dropped, records });
        const res = await fetch(this.o.ingestUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(batch) }).catch(() => null);
        if (!res || !res.ok) return;
        this.buffer.ack(ids, dropped);
        if (records.length < 500) return;
      }
    } finally {
      this.shipping = false;
    }
  }

  bufferedCount() {
    return this.buffer.count();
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
