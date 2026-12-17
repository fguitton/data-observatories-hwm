// The legacy node adapter (10-transition.md §3). Loaded by the site bridge only when its spec lists a legacy node.
// Calls only the mapped ove-client routes; never /execute, /shutdown, /start, /volume, /source, /mute, /unmute,
// /audio/*, /video/*, /reconciliation/state, /live, register or pairing.
import type { z } from 'zod';
import type { BridgeSpec, NodeObserved, OperationEnvelope, StepResult } from '@ove/spec-schema';

type LegacyNode = BridgeSpec['nodes'][number] & { legacy: NonNullable<BridgeSpec['nodes'][number]['legacy']> };
type Step = z.infer<typeof StepResult>;
type Observed = z.infer<typeof NodeObserved>;
type NodeRuntime = { node: LegacyNode; key: string; connected: boolean; observed: Observed | null; bootId: string; lastReconcile: number };

const STATUS_TIMEOUT_MS = 3000;
const ALLOWED = [/^GET \/status$/, /^GET \/info$/, /^GET \/browsers$/, /^GET \/browsers\/config$/, /^POST \/browsers\/config$/, /^POST \/browsers$/, /^DELETE \/browsers$/, /^POST \/browsers\/\d+\/reload$/, /^POST \/reboot$/, /^POST \/screenshot$/];

export type LegacyAdapterOptions = {
  statusEveryMs?: number;
  reconcileEveryMs?: number;
  now?: () => Date;
  onEvent?: (e: { node: string; level: 'info' | 'warning' | 'error'; message: string }) => void;
};

export class LegacyAdapter {
  private nodes = new Map<string, NodeRuntime>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(private o: LegacyAdapterOptions = {}) {}

  private iso() {
    return (this.o.now?.() ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  /** Load the legacy nodes from a bridge spec. Returns false when there are none (the bridge then unloads the adapter). */
  update(spec: BridgeSpec): boolean {
    const legacy = spec.nodes.filter((n): n is LegacyNode => n.management === 'legacy' && !!n.legacy);
    for (const id of [...this.nodes.keys()]) if (!legacy.some((n) => n.node === id)) this.nodes.delete(id);
    for (const n of legacy) {
      const key = spec.secrets[n.legacy.secret_ref];
      if (!key) {
        this.o.onEvent?.({ node: n.node, level: 'error', message: `no legacy key for ${n.legacy.secret_ref}` });
        continue;
      }
      const prev = this.nodes.get(n.node);
      this.nodes.set(n.node, { node: n, key, connected: prev?.connected ?? false, observed: prev?.observed ?? null, bootId: prev?.bootId ?? crypto.randomUUID(), lastReconcile: prev?.lastReconcile ?? 0 });
    }
    return legacy.length > 0;
  }

  start() {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.o.statusEveryMs ?? 15000);
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  get size() {
    return this.nodes.size;
  }

  private async call<T>(rt: NodeRuntime, method: string, path: string, body?: unknown, timeoutMs = 10000): Promise<T> {
    if (!ALLOWED.some((re) => re.test(`${method} ${path}`))) throw new Error(`legacy route ${method} ${path} is not allowed`);
    const host = rt.node.ip;
    if (!host) throw new Error('legacy node has no address');
    const res = await fetch(`http://${host}:${rt.node.legacy.port}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${rt.key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  /** Every status interval: /status, /info and /browsers; every reconcile interval, correct the browser config. */
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all([...this.nodes.values()].map((rt) => this.pollOne(rt)));
    } finally {
      this.polling = false;
    }
  }

  private async pollOne(rt: NodeRuntime) {
    let up = false;
    try {
      await this.call(rt, 'GET', '/status', undefined, STATUS_TIMEOUT_MS);
      up = true;
    } catch {
      up = false;
    }
    if (up !== rt.connected) this.o.onEvent?.({ node: rt.node.node, level: up ? 'info' : 'warning', message: `legacy node ${up ? 'answers' : 'does not answer'} on /status` });
    if (!up) {
      if (rt.connected) rt.bootId = crypto.randomUUID(); // it will come back as a new boot
      rt.connected = false;
      rt.observed = null;
      return;
    }
    rt.connected = true;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const [general, cpu, mem, proc] = await Promise.all(['general', 'cpu', 'memory', 'processes'].map((t) => this.infoCall(rt, t)));
    const browsers = await this.call<Record<string, { displayId: number; url: string }>>(rt, 'GET', '/browsers').catch(() => ({}) as Record<string, { displayId: number; url: string }>);
    const byDisplay = new Map(Object.values(browsers ?? {}).map((b) => [String(b.displayId), b]));
    rt.observed = {
      at: this.iso(),
      boot_id: rt.bootId,
      image_version: typeof general?.version === 'string' ? `ove-client ${general.version}` : null,
      policy_hash: null,
      uptime_s: num(general?.time?.uptime) !== null ? Math.floor(general!.time.uptime) : null,
      cpu_pct: num(proc?.currentLoad?.currentLoad),
      mem_pct: num(mem?.memory?.used) !== null && num(mem?.memory?.total) ? Math.round((mem!.memory.used / mem!.memory.total) * 1000) / 10 : null,
      temp_c: num(cpu?.temperature?.main),
      disk_free_pct: null,
      clock_offset_ms: null,
      outputs: rt.node.legacy.outputs.map((o) => {
        const b = byDisplay.get(o.display_id);
        // Legacy nodes have no crash or load capture: those fields are null.
        return { output: o.output, connector: o.connector, present: true, mode: null, url: b?.url ?? null, running: !!b, loaded: null, last_error: null, crashes_24h: null, last_crash_at: null, profile_present: null, annotations: {} };
      })
    };
    const now = Date.now();
    if (now - rt.lastReconcile >= (this.o.reconcileEveryMs ?? 60000)) {
      rt.lastReconcile = now;
      await this.reconcile(rt).catch((e) => this.o.onEvent?.({ node: rt.node.node, level: 'error', message: `reconcile failed: ${(e as Error).message}` }));
    }
  }

  private async infoCall(rt: NodeRuntime, type: string): Promise<Record<string, any> | null> {
    const host = rt.node.ip;
    try {
      const res = await fetch(`http://${host}:${rt.node.legacy.port}/api/v1/info?type=${type}`, { headers: { authorization: `Bearer ${rt.key}` }, signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
      return res.ok ? ((await res.json()) as Record<string, any>) : null;
    } catch {
      return null;
    }
  }

  /** The adapter reconciles: ove-client's own reconciliation is not trusted (review R1–R6). */
  async reconcile(rt: NodeRuntime): Promise<boolean> {
    const current = (await this.call<string[]>(rt, 'GET', '/browsers/config')) ?? [];
    const desired = [...current];
    for (const o of rt.node.legacy.outputs) {
      const i = Number(o.display_id);
      if (!Number.isInteger(i) || i < 0) continue;
      while (desired.length <= i) desired.push('');
      desired[i] = o.enabled && o.url ? o.url : '';
    }
    if (JSON.stringify(desired) === JSON.stringify(current)) return false;
    await this.call(rt, 'POST', '/browsers/config', { config: desired });
    await this.call(rt, 'DELETE', '/browsers');
    await this.call(rt, 'POST', '/browsers');
    this.o.onEvent?.({ node: rt.node.node, level: 'info', message: 'browser config corrected to the spec' });
    return true;
  }

  observed(): { node: string; observed: Observed | null; connected: boolean }[] {
    return [...this.nodes.values()].map((rt) => ({ node: rt.node.node, observed: rt.observed, connected: rt.connected }));
  }

  handles(node: string) {
    return this.nodes.has(node);
  }
  nodeOfOutput(output: string) {
    for (const rt of this.nodes.values()) if (rt.node.legacy.outputs.some((o) => o.output === output)) return rt.node.node;
    return null;
  }

  /** Run a mapped operation on legacy nodes. Steps carry their target. */
  async run(env: OperationEnvelope): Promise<{ steps: Step[]; result: Record<string, unknown> | null }> {
    const at = () => this.iso();
    const steps: Step[] = [];
    const result: Record<string, unknown> = {};
    for (const target of env.targets) {
      const nodeId = this.nodes.has(target) ? target : this.nodeOfOutput(target);
      const rt = nodeId ? this.nodes.get(nodeId) : undefined;
      const out = rt?.node.legacy.outputs.find((o) => o.output === target);
      const fail = (name: string, detail: string) => steps.push({ name, status: 'failed', at: at(), detail, target });
      if (!rt) {
        fail(env.kind, 'not a legacy node or output');
        continue;
      }
      try {
        switch (env.kind) {
          case 'reboot':
            await this.call(rt, 'POST', '/reboot');
            rt.connected = false;
            rt.bootId = crypto.randomUUID();
            steps.push({ name: 'reboot', status: 'passed', at: at(), target });
            break;
          case 'reload_output': {
            const browsers = await this.call<Record<string, { displayId: number }>>(rt, 'GET', '/browsers');
            const id = Object.entries(browsers ?? {}).find(([, b]) => String(b.displayId) === out?.display_id)?.[0];
            if (!id) {
              fail('reload_output', 'no browser on this display');
              break;
            }
            await this.call(rt, 'POST', `/browsers/${id}/reload`);
            steps.push({ name: 'reload_output', status: 'passed', at: at(), target });
            break;
          }
          case 'restart_output':
            // ove-client restarts every browser on the node; the preview lists them all.
            await this.call(rt, 'DELETE', '/browsers');
            await this.call(rt, 'POST', '/browsers');
            steps.push({ name: 'restart_output', status: 'passed', at: at(), target });
            break;
          case 'capture': {
            if (!out) {
              fail('capture', 'not an output');
              break;
            }
            const shots = await this.call<string[]>(rt, 'POST', '/screenshot', { method: 'response', screens: [Number(out.display_id)] });
            const dataUrl = shots?.[0];
            const m = dataUrl && /^data:(image\/\w+);base64,(.+)$/.exec(dataUrl);
            if (!m) {
              fail('capture', 'no image returned');
              steps.push({ name: 'uploaded', status: 'skipped', at: at(), target });
              break;
            }
            const bytes = Buffer.from(m[2]!, 'base64');
            const dims = m[1] === 'image/png' && bytes.length > 24 ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : { width: 0, height: 0 };
            // Not scaled down here (no image library in the bridge); legacy captures come at the client's size.
            (result.captures ??= [] as unknown[]) as unknown[];
            (result.captures as unknown[]).push({ output: target, taken_at: at(), mime: m[1], data: m[2], ...dims });
            steps.push({ name: 'capture', status: 'passed', at: at(), target }, { name: 'uploaded', status: 'passed', at: at(), target });
            break;
          }
          case 'identify':
            steps.push({ name: 'identify', status: 'skipped', at: at(), detail: 'legacy node', target });
            break;
          default:
            fail(env.kind, `${env.kind} is not offered for legacy nodes`);
        }
      } catch (e) {
        fail(env.kind, (e as Error).message);
      }
    }
    return { steps, result: Object.keys(result).length ? result : null };
  }
}
