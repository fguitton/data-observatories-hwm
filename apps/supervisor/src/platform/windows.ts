// A Windows node: the supervisor runs in the auto-logged-on user session and keeps one Chrome (or Edge) per monitor
// in kiosk mode on that monitor's bounds, driven over a DevTools pipe by the Linux platform's code. Monitors are
// named by position and EDID (windows-monitors.ts), never by Windows display number. Live frames are GDI copies of
// the monitor, taken by a PowerShell helper (windows-host.ts). NOT verified on Windows: see docs/windows-node.md.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, totalmem, uptime } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import type { FieldAck, NodeSpec, NodeSpecOutput, ObservedOutput } from '@ove/spec-schema';
import type { CdpPipe } from './cdp';
import { LinuxPlatform } from './linux';
import { pngThumb, THUMB_W, type FrameImage } from '../frames';
import type { HostMetrics } from './types';
import { PowerShellHost, type WindowsHost } from './windows-host';
import { identifyMonitors, resolveConnector, type Monitor } from './windows-monitors';

export type RunResult = { exitCode: number; stdout: string; stderr: string };
export type Run = (cmd: string[]) => RunResult;

export type WindowsPlatformOptions = {
  /** chrome.exe or msedge.exe; default: Chrome if installed, else Edge. */
  browser?: string;
  /** One browser profile per output, never wiped: C:\ProgramData\OVE-HWM\profiles */
  profilesDir: string;
  /** C:\ProgramData\OVE-HWM (disk metric, image version file). */
  dataDir: string;
  serial: string;
  mac: string;
  /** Registry key the browser reads user policy from; default HKCU\Software\Policies\Google\Chrome or …\Microsoft\Edge. */
  policyKey?: string;
  /** `screen` (default): a GDI copy of the monitor. `page`: the browser's own screenshot of its page. */
  capture?: 'screen' | 'page';
  imageVersion?: string;
  /** For tests: the machine, and how commands are run. */
  host?: WindowsHost;
  run?: Run;
};

export const WINDOWS_BROWSERS = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'];

const defaultRun: Run = (cmd) => {
  const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
  return { exitCode: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
};

/**
 * reg.exe commands that make `key` hold exactly `policy`: booleans and numbers as REG_DWORD, strings as REG_SZ, and
 * each list as a subkey of values "1", "2", … (Chrome's and Edge's list format), cleared first.
 */
export function policyRegCommands(key: string, policy: Record<string, unknown>): string[][] {
  const cmds: string[][] = [];
  for (const [name, v] of Object.entries(policy)) {
    if (Array.isArray(v)) {
      cmds.push(['reg', 'delete', `${key}\\${name}`, '/f']);
      v.forEach((item, i) => cmds.push(['reg', 'add', `${key}\\${name}`, '/v', String(i + 1), '/t', 'REG_SZ', '/d', String(item), '/f']));
    } else if (typeof v === 'boolean' || typeof v === 'number') cmds.push(['reg', 'add', key, '/v', name, '/t', 'REG_DWORD', '/d', String(Number(v)), '/f']);
    else cmds.push(['reg', 'add', key, '/v', name, '/t', 'REG_SZ', '/d', String(v), '/f']);
  }
  return cmds;
}

/** Clock offset in ms from `w32tm /query /status /verbose` ("Phase Offset: -0.0012345s"), or null. */
export function parsePhaseOffset(text: string): number | null {
  const m = /Phase Offset:\s*(-?[\d.]+)s/i.exec(text);
  return m ? Math.round(Number(m[1]) * 1e6) / 1000 : null;
}

const rect = (m: Monitor) => `${m.x},${m.y} ${m.width}x${m.height}`;

export class WindowsPlatform extends LinuxPlatform {
  private host: WindowsHost;
  private run: Run;
  private monitors: Monitor[] = [];
  /** Per connector: the monitor bounds its browser was placed on, to move it when the arrangement changes. */
  private placed = new Map<string, string>();
  private cpuTimes: { idle: number; total: number } | null = null;
  private clock: { at: number; offset: number | null } | null = null;

  constructor(private w: WindowsPlatformOptions) {
    const browser = w.browser ?? WINDOWS_BROWSERS.find((p) => existsSync(p)) ?? WINDOWS_BROWSERS[0]!;
    super({ chromium: browser, profilesDir: w.profilesDir, policyFile: '', dataDir: w.dataDir, imageVersionFile: join(w.dataDir, 'image-version'), serial: w.serial, mac: w.mac, followJournal: false });
    this.host = w.host ?? new PowerShellHost();
    this.run = w.run ?? defaultRun;
  }

  private get edge() {
    return /msedge\.exe$/i.test(this.o.chromium);
  }

  override imageVersion() {
    return this.w.imageVersion ?? super.imageVersion();
  }

  /** The monitors as last enumerated, with their names. */
  current(): Monitor[] {
    return this.monitors;
  }

  /**
   * Enumerates the monitors again. A changed set is reported, and a running browser whose monitor moved is restarted
   * on the new bounds, so a connector keeps following its position or panel.
   */
  async refresh(): Promise<Monitor[]> {
    let next: Monitor[];
    try {
      const r = await this.host.monitors();
      next = identifyMonitors(r.monitors, r.edids);
    } catch (e) {
      this.emit({ source: 'display', level: 'error', message: `monitor enumeration failed: ${(e as Error).message}`, connector: null });
      return this.monitors;
    }
    const describe = (ms: Monitor[]) => ms.map((m) => `${m.names[0] ?? m.device}=${m.device}@${rect(m)}`).join(', ');
    if (describe(next) !== describe(this.monitors) && this.monitors.length) this.emit({ source: 'display', level: 'warning', message: `monitors changed: ${describe(next) || 'none'}`, connector: null });
    this.monitors = next;
    for (const [c, b] of this.browsers) {
      const m = resolveConnector(next, c);
      const was = this.placed.get(c);
      if (!b.proc || !was || !m || rect(m) === was) continue;
      this.emit({ source: 'display', level: 'warning', message: `${c} moved from ${was} to ${rect(m)}; restarting its browser`, connector: c });
      await this.restart(b.spec).catch(() => {});
    }
    return next;
  }

  protected override connectors(): Set<string> {
    return new Set(this.monitors.flatMap((m) => m.names));
  }

  private monitor(o: NodeSpecOutput): Monitor {
    const m = resolveConnector(this.monitors, o.connector);
    if (!m) throw new Error(`connector ${o.connector} not connected (monitors: ${this.monitors.map((x) => x.names.join('/')).join(', ') || 'none'})`);
    return m;
  }

  override async apply(spec: z.infer<typeof NodeSpec>, previous: z.infer<typeof NodeSpec> | null): Promise<z.infer<typeof FieldAck>[]> {
    await this.refresh();
    return super.apply(spec, previous);
  }

  override async outputs(spec: z.infer<typeof NodeSpec>): Promise<z.infer<typeof ObservedOutput>[]> {
    await this.refresh();
    const out = await super.outputs(spec);
    return out.map((ob) => {
      const m = resolveConnector(this.monitors, ob.connector);
      if (!m) return ob;
      const [w, h] = (ob.mode ?? '').split('@')[0]!.split('x').map(Number);
      // the refresh rate is not read; report a mode only when the size differs from the spec's
      const mode = w === m.width && h === m.height ? ob.mode : `${m.width}x${m.height}`;
      const win: Record<string, string> = { device: m.device, bounds: rect(m), names: m.names.join(' ') };
      if (m.edid) win.edid = `${m.edid.manufacturer} ${m.edid.product} ${m.edid.serial} ${m.edid.name}`.trim().slice(0, 256);
      return { ...ob, mode, annotations: { ...ob.annotations, windows: win } };
    });
  }

  /** Kiosk on the monitor's bounds: Chrome opens its window where --window-position puts it and fills that monitor. */
  protected override browserArgs(o: NodeSpecOutput, profile: string): string[] {
    const m = this.monitor(o);
    this.placed.set(o.connector, rect(m));
    return [
      '--kiosk',
      `--window-position=${m.x},${m.y}`,
      `--window-size=${m.width},${m.height}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--noerrdialogs',
      '--disable-session-crashed-bubble',
      '--disable-features=Translate,MediaRouter',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      'about:blank'
    ];
  }

  /** Checks the window landed on its monitor; if not, moves it there and makes it full screen again. */
  protected override async prepare(cdp: CdpPipe, sessionId: string, o: NodeSpecOutput) {
    const m = this.monitor(o);
    try {
      const { windowId, bounds } = await cdp.send<{ windowId: number; bounds: { left: number; top: number; width: number; height: number } }>('Browser.getWindowForTarget', {}, sessionId);
      const cx = bounds.left + bounds.width / 2;
      const cy = bounds.top + bounds.height / 2;
      if (cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) return;
      this.emit({ source: 'display', level: 'warning', message: `${o.connector} opened at ${bounds.left},${bounds.top}, not on ${rect(m)}; moving it`, connector: o.connector });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: m.x, top: m.y, width: m.width, height: m.height } });
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    } catch (e) {
      this.emit({ source: 'display', level: 'warning', message: `could not check the window of ${o.connector}: ${(e as Error).message}`, connector: o.connector });
    }
  }

  /** User policy in HKCU. Machine policy (HKLM, from GPO) wins over it, so GPO must not set the same names. */
  protected override writePolicy(text: string) {
    const key = this.w.policyKey ?? `HKCU\\Software\\Policies\\${this.edge ? 'Microsoft\\Edge' : 'Google\\Chrome'}`;
    for (const cmd of policyRegCommands(key, JSON.parse(text))) {
      const r = this.run(cmd);
      // deleting a list that is not there yet fails harmlessly
      if (r.exitCode !== 0 && cmd[1] !== 'delete') throw new Error(`could not write browser policy to ${key}: ${r.stderr.trim() || r.stdout.trim()}`);
    }
  }

  override async showNotEnrolled(info: { serial: string; mac: string; fingerprint: string }) {
    await this.refresh();
    const first = this.monitors[0];
    if (!first) return;
    const html = `<!doctype html><meta charset=utf-8><body style="margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#eee;font:2.4vh system-ui"><div><h1>Not enrolled</h1><p>Serial <b>${info.serial}</b></p><p>MAC <b>${info.mac}</b></p><p>Fingerprint<br><code style="font-size:2vh">${info.fingerprint}</code></p><p>Outputs: ${this.monitors.map((m) => m.names.join(' / ')).join(', ')}</p><p>Add this node to the desired-state repository to enrol it.</p></div>`;
    const connector = first.names[0] ?? 'R1C1';
    await this.restart({ output: `local/${connector}`, connector, mode: `${first.width}x${first.height}@60`, rotation: 0, wall: null, c: null, r: null, url: 'data:text/html;base64,' + Buffer.from(html).toString('base64'), profile: 'not-enrolled', policy: null, enabled: true });
  }

  /** The browser's screenshot of its page, scaled to fit: the fallback when the screen cannot be copied. */
  private async pageShot(o: NodeSpecOutput, w: number, h: number, scale: number, format: 'jpeg' | 'png') {
    const { b, session } = this.browser(o);
    const r = await b.cdp!.send<{ data: string }>('Page.captureScreenshot', { format, ...(format === 'jpeg' ? { quality: 75 } : {}), clip: { x: 0, y: 0, width: w, height: h, scale } }, session);
    return r.data;
  }

  override async capture(o: NodeSpecOutput, maxW: number, maxH: number) {
    const f = await this.frame(o, maxW, maxH);
    return { mime: f.mime, data: f.data, width: f.width, height: f.height };
  }

  /**
   * What the monitor shows, copied from the desktop (anything over the browser included). If the copy fails, the
   * browser's own screenshot of its page, which cannot show a dialog or a dead browser; that is reported once.
   */
  override async frame(o: NodeSpecOutput, maxW: number, maxH: number): Promise<FrameImage> {
    const m = this.monitor(o);
    const scale = Math.min(maxW / m.width, maxH / m.height, 1);
    const width = Math.round(m.width * scale);
    const height = Math.round(m.height * scale);
    if (this.w.capture !== 'page') {
      try {
        const c = await this.host.copyScreen({ x: m.x, y: m.y, width: m.width, height: m.height }, width, height, 70);
        return { mime: 'image/jpeg', data: c.jpeg, width, height, thumb: pngThumb(Buffer.from(c.thumbPng, 'base64')) };
      } catch (e) {
        this.emit({ source: 'display', level: 'warning', message: `screen copy of ${o.connector} failed, using the page screenshot: ${(e as Error).message}`, connector: o.connector });
      }
    }
    const data = await this.pageShot(o, m.width, m.height, scale, 'jpeg');
    const tiny = await this.pageShot(o, m.width, m.height, THUMB_W / m.width, 'png');
    return { mime: 'image/jpeg', data, width, height, thumb: pngThumb(Buffer.from(tiny, 'base64')) };
  }

  override async metrics(): Promise<HostMetrics> {
    let idle = 0;
    let total = 0;
    for (const c of cpus()) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    let cpu: number | null = null;
    if (this.cpuTimes && total > this.cpuTimes.total) cpu = Math.round((1 - (idle - this.cpuTimes.idle) / (total - this.cpuTimes.total)) * 1000) / 10;
    this.cpuTimes = { idle, total };
    let disk: number | null = null;
    try {
      const s = statfsSync(this.w.dataDir);
      disk = Math.round((s.bavail / s.blocks) * 1000) / 10;
    } catch {
      /* none */
    }
    // w32tm once a minute: the offset changes slowly and the command is not free
    if (!this.clock || Date.now() - this.clock.at > 60000) {
      let offset: number | null = null;
      try {
        offset = parsePhaseOffset(this.run(['w32tm', '/query', '/status', '/verbose']).stdout);
      } catch {
        /* no w32tm */
      }
      this.clock = { at: Date.now(), offset };
    }
    // temperatures need admin rights through WMI (MSAcpi_ThermalZoneTemperature) and are often absent: not read
    return { uptime_s: Math.floor(uptime()), cpu_pct: cpu, mem_pct: Math.round((1 - freemem() / totalmem()) * 1000) / 10, temp_c: null, disk_free_pct: disk, clock_offset_ms: this.clock.offset };
  }

  /** shutdown.exe, as next-ove does; the session user holds SeShutdownPrivilege unless GPO removes it. */
  private shutdown(flag: '/r' | '/s') {
    spawn('shutdown.exe', [flag, '/f', '/t', '0', '/d', 'p:0:0', '/c', 'OVE-HWM'], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  }

  override async reboot() {
    this.shutdown('/r');
  }

  override async powerOff() {
    this.shutdown('/s');
  }

  /** Closes the browsers and the helper. */
  close() {
    for (const b of this.browsers.values()) this.stop(b);
    this.host.close();
  }
}

/** Reads a one-line file, or the fallback. */
export function readLine(path: string, fallback: string) {
  try {
    return readFileSync(path, 'utf8').trim() || fallback;
  } catch {
    return fallback;
  }
}
