// The real node: one Chromium per output under the Wayland kiosk compositor, with a DevTools pipe each.
// Phase 1 spike items (03-technology.md): the pipe from Bun (X12), sandboxed-frame console (X10), per-output capture.
// NOT verified on hardware. See apps/supervisor/README.md for what the image must provide.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { hostname, release, type } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { z } from 'zod';
import type { MachineFacts } from '@ove/facility-api';
import type { FieldAck, NodeSpec, NodeSpecOutput, ObservedOutput } from '@ove/spec-schema';
import { CdpPipe, type CdpEvent } from './cdp';
import { decodePpm, type Raster } from '../frames';
import { parseEdid } from './edid';
import type { HostMetrics, NotEnrolledInfo, Platform, RawRecord } from './types';

export type LinuxPlatformOptions = {
  chromium: string; // e.g. /usr/bin/chromium
  profilesDir: string; // writable, never wiped: /var/lib/ove/profiles
  policyFile: string; // managed policy JSON, e.g. /etc/chromium/policies/managed/ove.json (bind-mounted writable)
  dataDir: string; // /var/lib/ove (disk metric)
  imageVersionFile: string; // /etc/ove-image-version
  serial: string;
  mac: string;
  /** Follow the systemd journal for kernel, GPU and crash events (default true). */
  followJournal?: boolean;
};

export type Browser = { spec: NodeSpecOutput; proc: ChildProcess | null; cdp: CdpPipe | null; loaded: boolean; crashes: number[]; lastError: string | null; backoffMs: number; stopping: boolean; restartTimer?: ReturnType<typeof setTimeout> };

const LEVEL: Record<string, RawRecord['level']> = { verbose: 'debug', debug: 'debug', log: 'info', info: 'info', warning: 'warning', warn: 'warning', error: 'error', assert: 'error' };

/** The page each screen shows until the machine is enrolled: its enrolment code, large, as a data: URL. */
export function notEnrolledPage(info: NotEnrolledInfo, connector: string): string {
  const html = `<!doctype html><meta charset=utf-8><body style="margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#eee;font:2.4vh system-ui;text-align:center"><div><p style="margin:0;opacity:.7">Waiting for enrolment</p><p style="margin:.2em 0;font:700 22vh ui-monospace,monospace;letter-spacing:.05em">${info.code}</p><p style="font-size:4vh;margin:0"><b>${info.node}</b> · ${connector}</p><p style="opacity:.7">Approve this machine in the OVE-HWM console, under Machines, by this code.</p><p style="opacity:.5;font-size:1.8vh">Serial ${info.serial} · MAC ${info.mac}<br><code>${info.fingerprint}</code></p></div>`;
  return 'data:text/html;base64,' + Buffer.from(html).toString('base64');
}

export class LinuxPlatform implements Platform {
  readonly serial: string;
  readonly mac: string;
  protected browsers = new Map<string, Browser>();
  private listeners: ((r: RawRecord) => void)[] = [];
  private lastCpu: { idle: number; total: number } | null = null;
  protected policy: string | null = null;
  private journal: ChildProcess | null = null;

  constructor(protected o: LinuxPlatformOptions) {
    this.serial = o.serial;
    this.mac = o.mac;
    if (o.followJournal !== false) this.followJournal();
  }

  imageVersion() {
    try {
      return readFileSync(this.o.imageVersionFile, 'utf8').trim();
    } catch {
      return 'unknown';
    }
  }
  policyHash() {
    return this.policy;
  }
  onRecord(cb: (r: RawRecord) => void) {
    this.listeners.push(cb);
  }
  protected emit(r: RawRecord) {
    for (const l of this.listeners) l(r);
  }

  async apply(spec: z.infer<typeof NodeSpec>, previous: z.infer<typeof NodeSpec> | null): Promise<z.infer<typeof FieldAck>[]> {
    const acks: z.infer<typeof FieldAck>[] = [];
    try {
      const all = Object.values(spec.policies);
      const policy = {
        // a page served from a host is allowed by host; a data: page (the wall setup pattern) by Chrome's scheme pattern
        URLAllowlist: [...new Set(all.flatMap((p) => p.url_allowlist.map((u) => (u.startsWith('data:') ? 'data:*' : new URL(u).host))))],
        URLBlocklist: ['*'],
        DeveloperToolsAvailability: all.some((p) => p.devtools) ? 1 : 2,
        DownloadRestrictions: all.some((p) => p.downloads) ? 0 : 3,
        ExtensionInstallBlocklist: all.some((p) => p.extensions) ? [] : ['*'],
        PasswordManagerEnabled: all.some((p) => p.password_manager),
        PromotionalTabsEnabled: false,
        BrowserSignin: 0,
        SyncDisabled: true,
        TranslateEnabled: false,
        AutofillAddressEnabled: false,
        AutofillCreditCardEnabled: false
      };
      const text = JSON.stringify(policy, null, 2);
      this.writePolicy(text);
      this.policy = createHash('sha256').update(text).digest('hex').slice(0, 16);
      acks.push({ field: 'policies', status: 'applied' });
    } catch (e) {
      acks.push({ field: 'policies', status: 'failed', reason: (e as Error).message });
    }
    const present = this.connectors();
    for (const o of spec.outputs) {
      const field = `outputs.${o.connector}`;
      if (!present.has(o.connector)) {
        acks.push({ field, status: 'failed', reason: `connector ${o.connector} not connected` });
        continue;
      }
      const prev = previous?.outputs.find((x) => x.output === o.output);
      const b = this.browsers.get(o.connector);
      const changed = !b || !prev || prev.url !== o.url || prev.enabled !== o.enabled || prev.mode !== o.mode || prev.policy !== o.policy;
      try {
        if (changed) await this.restart(o);
        else b.spec = o;
        acks.push({ field, status: 'applied' });
      } catch (e) {
        acks.push({ field, status: 'failed', reason: (e as Error).message });
      }
    }
    for (const [c, b] of this.browsers) if (!spec.outputs.some((o) => o.connector === c)) this.stop(b);
    acks.push({ field: 'image', status: 'applied' }); // image updates run in their window through systemd-sysupdate
    return acks;
  }

  /** Writes the managed Chromium policy the browsers read at start. */
  protected writePolicy(text: string) {
    writeFileSync(this.o.policyFile, text);
  }

  /** The machine as it describes itself for enrolment: DMI, network card, and each connected screen's EDID. */
  facts(): MachineFacts {
    const dmi = (f: string) => {
      try {
        return readFileSync(join('/sys/class/dmi/id', f), 'utf8').trim() || null;
      } catch {
        return null;
      }
    };
    const vendor = dmi('sys_vendor');
    const product = dmi('product_name');
    const drm = (connector: string, f: string): Buffer | null => {
      try {
        const d = readdirSync('/sys/class/drm').find((x) => x.endsWith(`-${connector}`));
        return d ? readFileSync(join('/sys/class/drm', d, f)) : null;
      } catch {
        return null;
      }
    };
    const monitors = [...this.connectors()].sort().map((connector) => {
      const mode = drm(connector, 'modes')?.toString('utf8').split('\n')[0]?.trim();
      const edid = drm(connector, 'edid');
      return { connector, mode: mode && /^\d+x\d+$/.test(mode) ? `${mode}@60` : null, bounds: null, edid: edid && edid.length ? parseEdid(edid) : null };
    });
    return {
      hostname: hostname(),
      serial: this.serial === 'unknown' ? null : this.serial,
      macs: this.mac === '00:00:00:00:00:00' ? [] : [this.mac],
      model: [vendor, product].filter(Boolean).join(' ') || null,
      os: `${type()} ${release()}`,
      monitors
    };
  }

  /** DRM connectors reported as connected: /sys/class/drm/card*-<connector>/status. */
  protected connectors(): Set<string> {
    const out = new Set<string>();
    try {
      for (const d of readdirSync('/sys/class/drm')) {
        const m = /^card\d+-(.+)$/.exec(d);
        if (!m) continue;
        try {
          if (readFileSync(join('/sys/class/drm', d, 'status'), 'utf8').trim() === 'connected') out.add(m[1]!);
        } catch {
          /* not a connector */
        }
      }
    } catch {
      /* no DRM */
    }
    return out;
  }

  protected stop(b: Browser) {
    b.stopping = true;
    clearTimeout(b.restartTimer);
    b.proc?.kill('SIGTERM');
    b.proc = null;
    b.cdp = null;
    b.loaded = false;
  }

  protected async restart(o: NodeSpecOutput, keepCrashes?: number[]) {
    const old = this.browsers.get(o.connector);
    if (old) this.stop(old);
    const b: Browser = { spec: o, proc: null, cdp: null, loaded: false, crashes: keepCrashes ?? old?.crashes ?? [], lastError: null, backoffMs: old?.backoffMs ?? 1000, stopping: false };
    this.browsers.set(o.connector, b);
    if (!o.enabled || !o.url) return;
    const profile = join(this.o.profilesDir, o.profile);
    mkdirSync(profile, { recursive: true }); // persistent; never wiped (Vizzy's screen identity lives here)
    const proc = spawn(this.o.chromium, this.browserArgs(o, profile), { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, OVE_OUTPUT: o.connector } });
    b.proc = proc;
    const cdp = new CdpPipe(proc.stdio[3] as Writable, proc.stdio[4] as Readable);
    b.cdp = cdp;
    cdp.on((e) => this.onCdp(b, e));
    proc.on('exit', (code, signal) => {
      if (b.stopping || this.browsers.get(o.connector) !== b) return;
      b.crashes.push(Date.now());
      b.loaded = false;
      b.lastError = `browser exited (${signal ?? code})`;
      this.emit({ source: 'crash', level: 'critical', message: `browser for ${o.connector} exited (${signal ?? code}); restarting in ${b.backoffMs} ms`, connector: o.connector });
      // Restart=always with back-off, one screen at a time
      b.restartTimer = setTimeout(() => void this.restart(o, b.crashes), b.backoffMs);
      b.backoffMs = Math.min(60000, b.backoffMs * 2);
    });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    if (!page) throw new Error('no page target');
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await this.enable(cdp, sessionId, true);
    await this.prepare(cdp, sessionId, o);
    await cdp.send('Page.navigate', { url: o.url }, sessionId);
    (b as Browser & { session?: string }).session = sessionId;
  }

  /** Command line of the browser for one output; it must keep `--remote-debugging-pipe`. */
  protected browserArgs(o: NodeSpecOutput, profile: string): string[] {
    const [w, h] = o.mode.split('@')[0]!.split('x');
    return ['--kiosk', '--no-first-run', '--noerrdialogs', '--disable-session-crashed-bubble', '--remote-debugging-pipe', `--user-data-dir=${profile}`, `--window-size=${w},${h}`, '--ozone-platform=wayland', `--class=ove-output-${o.connector}`, 'about:blank'];
  }

  /** Runs on the output's page before it loads its URL. The kiosk needs nothing here. */
  protected async prepare(_cdp: CdpPipe, _sessionId: string, _o: NodeSpecOutput): Promise<void> {}

  private async enable(cdp: CdpPipe, sessionId: string, main: boolean) {
    await Promise.all([
      cdp.send('Runtime.enable', {}, sessionId),
      cdp.send('Log.enable', {}, sessionId),
      main ? cdp.send('Page.enable', {}, sessionId) : Promise.resolve(),
      cdp.send('Network.enable', {}, sessionId),
      cdp.send('Inspector.enable', {}, sessionId),
      cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId)
    ]).catch(() => {});
  }

  private onCdp(b: Browser, e: CdpEvent) {
    // a browser being replaced can still deliver its last events after its pipe was let go
    if (b.stopping || !b.cdp) return;
    const c = b.spec.connector;
    const p = e.params as Record<string, any>;
    switch (e.method) {
      case 'Target.attachedToTarget':
        // frames and workers, including sandboxed ones (X10); the page itself already has its own session, and a
        // second enabled session on it would report every console line twice
        if (p.targetInfo?.type !== 'page') void this.enable(b.cdp, p.sessionId, false);
        break;
      case 'Runtime.consoleAPICalled': {
        const text = (p.args as { value?: unknown; description?: string }[]).map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description ?? '')).join(' ');
        this.emit({ source: 'console', level: LEVEL[p.type] ?? 'info', message: text, connector: c });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        this.emit({ source: 'exception', level: 'error', message: `${d.exception?.description ?? d.text} at ${d.url ?? ''}:${d.lineNumber ?? ''}`, connector: c });
        break;
      }
      case 'Log.entryAdded':
        this.emit({ source: 'console', level: LEVEL[p.entry.level] ?? 'info', message: `${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ''}`, connector: c });
        break;
      case 'Page.loadEventFired':
        b.loaded = true;
        b.lastError = null;
        b.backoffMs = 1000;
        this.emit({ source: 'load', level: 'info', message: `loaded ${b.spec.url}`, connector: c });
        break;
      case 'Page.frameNavigated':
        if (!p.frame.parentId) b.loaded = false;
        break;
      case 'Network.loadingFailed':
        if (p.type === 'Document' || Math.random() < 0.1) this.emit({ source: 'load', level: p.type === 'Document' ? 'error' : 'warning', message: `${p.type} failed: ${p.errorText}${p.blockedReason ? ` (${p.blockedReason})` : ''}`, connector: c });
        if (p.type === 'Document') b.lastError = p.errorText;
        break;
      case 'Inspector.targetCrashed':
        b.crashes.push(Date.now());
        b.loaded = false;
        b.lastError = 'renderer crashed';
        this.emit({ source: 'crash', level: 'critical', message: 'renderer crashed', connector: c });
        void b.cdp?.send('Page.reload', {}, (b as Browser & { session?: string }).session).catch(() => {});
        break;
    }
  }

  async outputs(spec: z.infer<typeof NodeSpec>): Promise<z.infer<typeof ObservedOutput>[]> {
    const present = this.connectors();
    const day = Date.now() - 86400000;
    return Promise.all(
      spec.outputs.map(async (o) => {
        const b = this.browsers.get(o.connector);
        let url: string | null = null;
        const session = (b as (Browser & { session?: string }) | undefined)?.session;
        if (b?.cdp && session) {
          try {
            const r = await b.cdp.send<{ result: { value: string } }>('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, session);
            url = r.result.value;
          } catch {
            url = null;
          }
        }
        const crashes = (b?.crashes ?? []).filter((t) => t > day);
        return {
          output: o.output,
          connector: o.connector,
          present: present.has(o.connector),
          mode: o.mode,
          url,
          running: !!b?.proc && b.proc.exitCode === null,
          loaded: b?.loaded ?? false,
          last_error: b?.lastError ?? null,
          crashes_24h: crashes.length,
          last_crash_at: crashes.length ? new Date(crashes.at(-1)!).toISOString().replace(/\.\d{3}Z$/, 'Z') : null,
          profile_present: existsSync(join(this.o.profilesDir, o.profile)),
          annotations: {}
        };
      })
    );
  }

  async metrics(): Promise<HostMetrics> {
    const read = (p: string) => {
      try {
        return readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    };
    const uptime = read('/proc/uptime');
    const stat = read('/proc/stat')?.split('\n')[0]?.split(/\s+/).slice(1).map(Number);
    let cpu: number | null = null;
    if (stat) {
      const idle = stat[3]! + (stat[4] ?? 0);
      const total = stat.reduce((a, b) => a + b, 0);
      if (this.lastCpu) cpu = Math.round((1 - (idle - this.lastCpu.idle) / Math.max(1, total - this.lastCpu.total)) * 1000) / 10;
      this.lastCpu = { idle, total };
    }
    const mem = read('/proc/meminfo');
    const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(mem ?? '')?.[1] ?? NaN);
    const memPct = mem ? Math.round((1 - kb('MemAvailable') / kb('MemTotal')) * 1000) / 10 : null;
    let temp: number | null = null;
    try {
      for (const h of readdirSync('/sys/class/hwmon')) for (const f of readdirSync(join('/sys/class/hwmon', h))) if (/^temp\d+_input$/.test(f)) temp = Math.max(temp ?? -Infinity, Number(read(join('/sys/class/hwmon', h, f))) / 1000);
    } catch {
      /* none */
    }
    let disk: number | null = null;
    try {
      const s = statfsSync(this.o.dataDir);
      disk = Math.round((s.bavail / s.blocks) * 1000) / 10;
    } catch {
      /* none */
    }
    let offset: number | null = null;
    try {
      const r = Bun.spawnSync(['chronyc', '-c', 'tracking']);
      const f = r.stdout.toString().split(',');
      if (f[4]) offset = Math.round(Number(f[4]) * 1e6) / 1000; // seconds → ms
    } catch {
      /* no chrony */
    }
    return { uptime_s: uptime ? Math.floor(Number(uptime.split(' ')[0])) : null, cpu_pct: cpu, mem_pct: memPct, temp_c: temp, disk_free_pct: disk, clock_offset_ms: offset };
  }

  /** kernel, GPU, OOM, coredump and unit events from the journal. */
  private followJournal() {
    try {
      const j = spawn('journalctl', ['-o', 'json', '--follow', '-n', '0'], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.journal = j;
      let buf = '';
      j.stdout!.setEncoding('utf8');
      j.stdout!.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            this.onJournal(JSON.parse(line));
          } catch {
            /* skip */
          }
        }
      });
      j.on('error', () => {});
    } catch {
      /* no journal (not Linux) */
    }
  }
  private onJournal(e: Record<string, string>) {
    const msg = e.MESSAGE ?? '';
    const prio = Number(e.PRIORITY ?? 6);
    const level: RawRecord['level'] = prio <= 2 ? 'critical' : prio <= 3 ? 'error' : prio <= 4 ? 'warning' : 'info';
    if (e._TRANSPORT === 'kernel') {
      const source = /amdgpu|i915|nouveau|nvidia|gpu hang|GPU reset/i.test(msg) ? 'gpu' : /Out of memory|oom-kill/i.test(msg) ? 'kernel' : /HDMI|DP-\d|hotplug|connector/i.test(msg) ? 'display' : 'kernel';
      if (level !== 'info' || source !== 'kernel') this.emit({ source, level, message: msg, connector: /\b((?:DP|HDMI)-[A-Z]?-?\d+)\b/.exec(msg)?.[1] ?? null });
    } else if (e.COREDUMP_EXE || e.MESSAGE_ID === 'fc2e22bc6ee647b6b90729ab34a250b1') this.emit({ source: 'crash', level: 'error', message: `core dump: ${e.COREDUMP_EXE ?? msg}`, connector: null });
    else if (e.UNIT && /failed|Failed with result/.test(msg)) this.emit({ source: 'kernel', level: 'error', message: `${e.UNIT}: ${msg}`, connector: null });
  }

  protected browser(o: NodeSpecOutput) {
    const b = this.browsers.get(o.connector);
    const session = (b as (Browser & { session?: string }) | undefined)?.session;
    if (!b?.cdp || !session) throw new Error('browser not running');
    return { b, session };
  }
  async restartOutput(o: NodeSpecOutput) {
    await this.restart(o);
  }
  async reloadOutput(o: NodeSpecOutput) {
    const { b, session } = this.browser(o);
    b.loaded = false;
    await b.cdp!.send('Page.reload', { ignoreCache: true }, session);
  }
  private overlay(o: NodeSpecOutput, html: string, seconds: number | null) {
    const { b, session } = this.browser(o);
    const js = `(() => { const d = document.createElement('div'); d.setAttribute('data-ove-overlay', ''); d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;font:bold 12vh system-ui;background:#000;color:#fff'; d.innerHTML = ${JSON.stringify(html)}; document.documentElement.appendChild(d); ${seconds ? `setTimeout(() => d.remove(), ${seconds * 1000});` : ''} })()`;
    return b.cdp!.send('Runtime.evaluate', { expression: js }, session);
  }
  async identify(o: NodeSpecOutput, seconds: number) {
    await this.overlay(o, `${o.wall ?? ''} ${o.c ?? ''}:${o.r ?? ''}<br><small>${o.output}</small>`, seconds);
  }
  async blank(o: NodeSpecOutput) {
    await this.overlay(o, '', null);
  }
  async capture(o: NodeSpecOutput, maxW: number, maxH: number) {
    // Compositor screen copy of the whole output (spike: grim on a wlroots compositor), scaled on the node.
    const [w, h] = o.mode.split('@')[0]!.split('x').map(Number) as [number, number];
    const scale = Math.min(maxW / w, maxH / h, 1);
    const r = Bun.spawnSync(['grim', '-o', o.connector, '-s', String(scale), '-t', 'jpeg', '-q', '80', '-']);
    if (r.exitCode !== 0) throw new Error(`screen copy failed: ${r.stderr.toString().trim()}`);
    return { mime: 'image/jpeg', data: Buffer.from(r.stdout).toString('base64'), width: Math.round(w * scale), height: Math.round(h * scale) };
  }
  /** Two compositor screen copies of the output: the image, and a 32-pixel-wide PPM for the thumbnail. */
  /** One screen copy of the output from the compositor, at its own resolution, as raw PPM (no encoding cost). */
  async screen(o: NodeSpecOutput): Promise<Raster> {
    const img = Bun.spawnSync(['grim', '-o', o.connector, '-t', 'ppm', '-']);
    if (img.exitCode !== 0) throw new Error(`screen copy failed: ${img.stderr.toString().trim()}`);
    return decodePpm(img.stdout);
  }
  async reboot() {
    spawn('systemctl', ['reboot'], { stdio: 'ignore', detached: true }); // logind, allowed by one polkit rule
  }
  async powerOff() {
    spawn('systemctl', ['poweroff'], { stdio: 'ignore', detached: true });
  }
  /** Every screen shows the enrolment code, large, so an administrator can match the machine in the console. */
  async showNotEnrolled(info: NotEnrolledInfo) {
    for (const connector of [...this.connectors()].sort()) {
      await this.restart({ output: `local/${connector}`, connector, mode: '1920x1080@60', rotation: 0, wall: null, c: null, r: null, url: notEnrolledPage(info, connector), profile: `not-enrolled-${connector}`, policy: null, enabled: true });
    }
  }

}
