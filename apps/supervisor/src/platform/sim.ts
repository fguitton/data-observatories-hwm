// A virtual node for CI and the simulated site: outputs, a test page that logs, throws and crashes on cue.
import type { MachineFacts } from '@ove/facility-api';
import type { z } from 'zod';
import type { FieldAck, NodeSpec, NodeSpecOutput, ObservedOutput } from '@ove/spec-schema';
import { solidRaster, type Raster } from '../frames';
import type { HostMetrics, NotEnrolledInfo, Platform, RawRecord } from './types';

type OutputSim = { connector: string; present: boolean; mode: string | null; url: string | null; running: boolean; loaded: boolean; crashes: number[]; last_error: string | null; blanked: boolean; identifyUntil: number; loadTimer?: ReturnType<typeof setTimeout> };

// 1×1 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

export type SimPlatformOptions = {
  serial: string;
  mac: string;
  connectors: string[];
  /** Host name reported for enrolment. */
  hostname?: string;
  imageVersion?: string;
  loadDelayMs?: number;
  metrics?: Partial<HostMetrics>;
  /** Called by `reboot()`; the harness restarts the supervisor's session with a new boot ID. */
  onReboot?: () => void;
  onPowerOff?: () => void;
};

export class SimPlatform implements Platform {
  readonly serial: string;
  readonly mac: string;
  version: string;
  outs = new Map<string, OutputSim>();
  metricsValue: HostMetrics;
  /** Fields whose apply fails, e.g. `outputs.DP-2` (fault tests). */
  failApply = new Set<string>();
  notEnrolledShown: NotEnrolledInfo | null = null;
  rebooting = false;
  off = false;
  events: string[] = [];
  private listeners: ((r: RawRecord) => void)[] = [];
  private policy: string | null = null;
  private allow: string[] = [];

  constructor(private o: SimPlatformOptions) {
    this.serial = o.serial;
    this.mac = o.mac;
    this.version = o.imageVersion ?? '2026.12.1';
    for (const c of o.connectors) this.outs.set(c, { connector: c, present: true, mode: null, url: null, running: false, loaded: false, crashes: [], last_error: null, blanked: false, identifyUntil: 0 });
    this.metricsValue = { uptime_s: 100, cpu_pct: 12, mem_pct: 40, temp_c: 55, disk_free_pct: 60, clock_offset_ms: 2, ...o.metrics };
  }

  imageVersion() {
    return this.version;
  }
  policyHash() {
    return this.policy;
  }
  onRecord(cb: (r: RawRecord) => void) {
    this.listeners.push(cb);
  }
  emit(r: RawRecord) {
    for (const l of this.listeners) l(r);
  }

  private start(s: OutputSim, url: string | null) {
    clearTimeout(s.loadTimer);
    s.url = url;
    s.running = !!url;
    s.loaded = false;
    s.blanked = false;
    if (!url) return;
    const allowed = this.allow.some((a) => url.startsWith(a));
    s.loadTimer = setTimeout(() => {
      if (!allowed) {
        s.last_error = 'blocked by policy';
        this.emit({ source: 'load', level: 'error', message: `navigation to ${url} blocked by policy`, connector: s.connector });
        return;
      }
      s.loaded = true;
      s.last_error = null;
      this.emit({ source: 'load', level: 'info', message: `loaded ${url}`, connector: s.connector });
    }, this.o.loadDelayMs ?? 30);
  }

  async apply(spec: z.infer<typeof NodeSpec>, previous: z.infer<typeof NodeSpec> | null): Promise<z.infer<typeof FieldAck>[]> {
    const acks: z.infer<typeof FieldAck>[] = [];
    this.allow = Object.values(spec.policies).flatMap((p) => p.url_allowlist);
    this.policy = this.failApply.has('policies') ? this.policy : JSON.stringify(spec.policies).length.toString(16);
    acks.push(this.failApply.has('policies') ? { field: 'policies', status: 'failed', reason: 'policy write failed' } : { field: 'policies', status: 'applied' });
    for (const o of spec.outputs) {
      const field = `outputs.${o.connector}`;
      const s = this.outs.get(o.connector);
      if (!s || !s.present) {
        acks.push({ field, status: 'failed', reason: `connector ${o.connector} not present` });
        continue;
      }
      if (this.failApply.has(field)) {
        acks.push({ field, status: 'failed', reason: 'simulated failure' });
        continue;
      }
      const prev = previous?.outputs.find((x) => x.output === o.output);
      s.mode = o.mode;
      const changed = !prev || prev.url !== o.url || prev.enabled !== o.enabled || prev.mode !== o.mode || prev.policy !== o.policy || !s.running;
      if (changed) this.start(s, o.enabled ? o.url : null);
      acks.push({ field, status: 'applied' });
    }
    acks.push({ field: 'image', status: 'applied' });
    return acks;
  }

  async outputs(spec: z.infer<typeof NodeSpec>): Promise<z.infer<typeof ObservedOutput>[]> {
    const day = Date.now() - 86400000;
    return spec.outputs.map((o) => {
      const s = this.outs.get(o.connector);
      const crashes = s?.crashes.filter((t) => t > day) ?? [];
      return {
        output: o.output,
        connector: o.connector,
        present: !!s?.present,
        mode: s?.mode ?? null,
        url: s?.running ? s.url : null,
        running: s?.running ?? false,
        loaded: (s?.loaded && !s.blanked) ?? false,
        last_error: s?.last_error ?? null,
        crashes_24h: crashes.length,
        last_crash_at: crashes.length ? new Date(crashes.at(-1)!).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
        profile_present: true,
        annotations: {}
      };
    });
  }

  async metrics() {
    return { ...this.metricsValue };
  }
  private get(o: NodeSpecOutput) {
    const s = this.outs.get(o.connector);
    if (!s?.present) throw new Error(`connector ${o.connector} not present`);
    return s;
  }
  async restartOutput(o: NodeSpecOutput) {
    this.events.push(`restart ${o.connector}`);
    this.start(this.get(o), o.enabled ? o.url : null);
  }
  async reloadOutput(o: NodeSpecOutput) {
    this.events.push(`reload ${o.connector}`);
    const s = this.get(o);
    if (!s.running) throw new Error('browser not running');
    this.start(s, s.url);
  }
  async identify(o: NodeSpecOutput, seconds: number) {
    this.events.push(`identify ${o.connector}`);
    this.get(o).identifyUntil = Date.now() + seconds * 1000;
  }
  async blank(o: NodeSpecOutput) {
    this.events.push(`blank ${o.connector}`);
    this.get(o).blanked = true;
  }
  async capture(o: NodeSpecOutput, maxW: number, maxH: number) {
    const s = this.get(o);
    if (!s.running) throw new Error('nothing on screen');
    return { mime: 'image/png', data: PNG, width: maxW, height: maxH };
  }
  /**
   * A flat tile standing for what the output shows: a colour from its URL, black when nothing is shown or blanked,
   * white while identifying. Tests change `frameTint` to make the picture change.
   */
  async screen(o: NodeSpecOutput): Promise<Raster> {
    const s = this.get(o);
    let rgb: [number, number, number] = [0, 0, 0];
    if (Date.now() < s.identifyUntil) rgb = [255, 255, 255];
    else if (s.running && s.loaded && !s.blanked && s.url) {
      const hue = (Bun.hash.crc32(s.url + this.frameTint) >>> 0) % 360;
      const f = (n: number) => Math.round(255 * (0.45 - 0.35 * Math.max(-1, Math.min(Math.min((n + hue / 30) % 12 - 3, 9 - ((n + hue / 30) % 12)), 1))));
      rgb = [f(0), f(8), f(4)];
    }
    // a quarter of the mode keeps the tests quick, and is still larger than a preview
    const [w, h] = o.mode.split('@')[0]!.split('x').map(Number) as [number, number];
    return solidRaster(Math.round(w / 4), Math.round(h / 4), rgb);
  }
  /** Changes every simulated picture (tests of change detection). */
  frameTint = '';
  async reboot() {
    this.events.push('reboot');
    for (const s of this.outs.values()) {
      clearTimeout(s.loadTimer);
      Object.assign(s, { running: false, loaded: false });
    }
    this.metricsValue.uptime_s = 0;
    this.o.onReboot?.();
  }
  async powerOff() {
    this.events.push('poweroff');
    this.off = true;
    this.o.onPowerOff?.();
  }
  facts(): MachineFacts {
    return {
      hostname: this.o.hostname ?? 'sim-host',
      serial: this.serial,
      macs: [this.mac],
      model: 'Simulated render node',
      os: 'sim',
      monitors: [...this.outs.keys()].map((connector, i) => ({ connector, mode: '1920x1080@60', bounds: { x: 0, y: i * 1080, w: 1920, h: 1080 }, edid: { make: 'SAM', model: 'QM55C', serial: `SIM${this.serial}${i}` } }))
    };
  }
  async showNotEnrolled(info: NotEnrolledInfo) {
    this.notEnrolledShown = info;
  }

  // ── the test page, on cue ──
  page(connector: string) {
    const s = this.outs.get(connector)!;
    return {
      log: (level: RawRecord['level'], message: string) => this.emit({ source: 'console', level, message, connector }),
      context: (fields: Record<string, string>) => this.emit({ source: 'console', level: 'info', message: `[vizzy-context] ${JSON.stringify(fields)}`, connector }),
      throw: (message: string) => this.emit({ source: 'exception', level: 'error', message: `Uncaught Error: ${message}`, connector }),
      crash: () => {
        s.crashes.push(Date.now());
        s.loaded = false;
        s.last_error = 'renderer crashed';
        this.emit({ source: 'crash', level: 'critical', message: 'renderer process crashed (Inspector.targetCrashed)', connector });
        // Restart=always: the browser comes back with back-off
        setTimeout(() => this.start(s, s.url), (this.o.loadDelayMs ?? 30) * 2);
      },
      unplug: () => Object.assign(s, { present: false, running: false, loaded: false })
    };
  }
}
