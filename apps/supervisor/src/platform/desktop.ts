// A node on a developer's desktop: the Linux platform's browser handling (one Chrome per output, driven over a
// DevTools pipe) with ordinary windows instead of kiosks on DRM connectors. Each window is placed by the output's
// wall position and shrunk by `scale`, and the page is laid out at the output's full mode, so a wall appears as a
// small grid of windows on screen. For demos and checking content; never used on a real node.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { join } from 'node:path';
import type { NodeSpecOutput } from '@ove/spec-schema';
import { LinuxPlatform } from './linux';
import { decodePng, downscale, encodeJpeg, type Raster } from '../frames';
import type { HostMetrics } from './types';

export type DesktopPlatformOptions = {
  /** Chrome or Chromium executable, e.g. /Applications/Google Chrome.app/Contents/MacOS/Google Chrome */
  chrome: string;
  /** One Chrome profile per output is kept here. */
  profilesDir: string;
  serial: string;
  mac: string;
  /** Host name reported for enrolment (default: this computer's). */
  hostname?: string;
  /** The connectors this node pretends to have, e.g. DP-1…DP-4. */
  connectors: string[];
  /** Window size as a fraction of the output's mode, applied as Chrome's page zoom (default 0.25: 1920×1080 → 480×270). */
  scale?: number;
  /**
   * Where a connector's window goes, in wall cells: the physical place of its panel. By default the spec's c:r, so
   * the windows follow the configuration; a fixed place makes them stay put whatever the configuration says.
   */
  place?: (connector: string) => { c: number; r: number } | null;
  /** Screen position of the wall's column 1, row 1 (default 40, 80). */
  origin?: { x: number; y: number };
  imageVersion?: string;
  /** Called after the browsers close on `reboot()`; the harness brings the node back. */
  onReboot?: () => void;
  onPowerOff?: () => void;
};

/** Height of an app window's title bar on macOS, in points; the window is made this much taller than the page. */
const TITLE_BAR = 32;

export const DEFAULT_CHROME: Record<string, string> = {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  linux: '/usr/bin/chromium',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
};

export class DesktopPlatform extends LinuxPlatform {
  private scale: number;
  private origin: { x: number; y: number };

  constructor(private d: DesktopPlatformOptions) {
    super({ chromium: d.chrome, profilesDir: d.profilesDir, policyFile: '', dataDir: d.profilesDir, imageVersionFile: '', serial: d.serial, mac: d.mac, followJournal: false });
    this.scale = d.scale ?? 0.25;
    this.origin = d.origin ?? { x: 40, y: 80 };
  }

  override imageVersion() {
    return this.d.imageVersion ?? 'desktop';
  }

  /** Chrome on a desktop does not read a managed-policy file from here; the hash is still reported. */
  protected override writePolicy(_text: string) {}

  protected override connectors() {
    return new Set(this.d.connectors);
  }

  /** Several simulated machines share this computer: each reports its own name, and its windows as its screens. */
  override facts() {
    const f = super.facts();
    return { ...f, hostname: this.d.hostname ?? f.hostname, model: f.model ?? 'Desktop Chrome', monitors: f.monitors.map((m) => ({ ...m, mode: m.mode ?? '1920x1080@60' })) };
  }

  private size(o: NodeSpecOutput) {
    const [w, h] = o.mode.split('@')[0]!.split('x').map(Number) as [number, number];
    return { w, h, ww: Math.round(w * this.scale), wh: Math.round(h * this.scale) };
  }

  protected override browserArgs(o: NodeSpecOutput, profile: string): string[] {
    const { ww, wh } = this.size(o);
    this.setZoom(profile);
    // place by wall position; outputs not on a wall go in a row below
    const index = this.d.connectors.indexOf(o.connector);
    const fixed = this.d.place?.(o.connector) ?? null;
    const c = fixed?.c ?? o.c ?? index + 1;
    const r = fixed?.r ?? o.r ?? 6;
    const x = this.origin.x + (c - 1) * (ww + 6);
    const y = this.origin.y + (r - 1) * (wh + TITLE_BAR + 6);
    return [
      '--no-first-run',
      '--no-default-browser-check',
      '--noerrdialogs',
      '--disable-session-crashed-bubble',
      '--disable-features=Translate,MediaRouter',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      `--window-position=${x},${y}`,
      `--window-size=${ww},${wh + TITLE_BAR}`,
      // an app window (no tabs, no address bar); Chrome ignores --app for about: URLs
      `--app=data:text/html,<title>${encodeURIComponent(o.output)}</title><body style="background:#000">`
    ];
  }

  /**
   * The page must lay out at the output's full mode (innerWidth 1920) in a window `scale` of that size, drawn at the
   * screen's own resolution. Chrome's page zoom does exactly that; forcing a device scale factor does not on macOS
   * (the layout stays at the window's size), and device emulation is not drawn in an ordinary window. The default
   * zoom is only read from the profile, so it is written there before the browser starts.
   */
  private setZoom(profile: string) {
    const file = join(profile, 'Default', 'Preferences');
    let prefs: Record<string, any> = {};
    try {
      prefs = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      /* first start */
    }
    prefs.partition = { ...prefs.partition, default_zoom_level: { ...prefs.partition?.default_zoom_level, x: Math.log(this.scale) / Math.log(1.2) } };
    mkdirSync(join(profile, 'Default'), { recursive: true });
    writeFileSync(file, JSON.stringify(prefs));
  }

  /**
   * The capture operation, made the same way as live frames: one grab, shrunk here. Asking DevTools for a scaled
   * capture (clip.scale) re-renders the window at that size for a moment, which shows as a flash.
   */
  override async capture(o: NodeSpecOutput, maxW: number, maxH: number): Promise<{ mime: string; data: string; width: number; height: number }> {
    const img = encodeJpeg(downscale(await this.screen(o), maxW, maxH), 80);
    return { mime: img.mime, data: Buffer.from(img.data).toString('base64'), width: img.width, height: img.height };
  }

  /**
   * The window's contents at the pixels they are drawn with (on a Retina screen, twice the window's size in points).
   * No clip and no scale: anything else makes Chrome emulate another size for the capture, and the window flashes.
   */
  override async screen(o: NodeSpecOutput): Promise<Raster> {
    const { b, session } = this.browser(o);
    const r = await b.cdp!.send<{ data: string }>('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true }, session);
    return decodePng(Buffer.from(r.data, 'base64'));
  }

  override async metrics(): Promise<HostMetrics> {
    const n = cpus().length || 1;
    return {
      uptime_s: Math.floor(uptime()),
      cpu_pct: Math.min(100, Math.round((loadavg()[0]! / n) * 1000) / 10),
      mem_pct: Math.round((1 - freemem() / totalmem()) * 1000) / 10,
      temp_c: null,
      disk_free_pct: null,
      clock_offset_ms: 0
    };
  }

  /** Closes every window. */
  shutdown() {
    for (const b of this.browsers.values()) this.stop(b);
  }

  override async reboot() {
    this.shutdown();
    this.d.onReboot?.();
  }

  override async powerOff() {
    this.shutdown();
    this.d.onPowerOff?.();
  }
}

