// A node on a developer's desktop: the Linux platform's browser handling (one Chrome per output, driven over a
// DevTools pipe) with ordinary windows instead of kiosks on DRM connectors. Each window is placed by the output's
// wall position and shrunk by `scale`, and the page is laid out at the output's full mode, so a wall appears as a
// small grid of windows on screen. For demos and checking content; never used on a real node.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem, uptime } from 'node:os';
import { join } from 'node:path';
import type { NodeSpecOutput } from '@ove/spec-schema';
import type { CdpPipe } from './cdp';
import { LinuxPlatform } from './linux';
import { pngThumb, THUMB_W, type FrameImage } from '../frames';
import type { HostMetrics } from './types';

export type DesktopPlatformOptions = {
  /** Chrome or Chromium executable, e.g. /Applications/Google Chrome.app/Contents/MacOS/Google Chrome */
  chrome: string;
  /** One Chrome profile per output is kept here. */
  profilesDir: string;
  serial: string;
  mac: string;
  /** The connectors this node pretends to have, e.g. DP-1…DP-4. */
  connectors: string[];
  /** Window size as a fraction of the output's mode, applied as Chrome's page zoom (default 0.25: 1920×1080 → 480×270). */
  scale?: number;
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
  /** Per connector: the page's pixel ratio, for captures. */
  private view = new Map<string, { dpr: number }>();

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

  private size(o: NodeSpecOutput) {
    const [w, h] = o.mode.split('@')[0]!.split('x').map(Number) as [number, number];
    return { w, h, ww: Math.round(w * this.scale), wh: Math.round(h * this.scale) };
  }

  protected override browserArgs(o: NodeSpecOutput, profile: string): string[] {
    const { ww, wh } = this.size(o);
    this.setZoom(profile);
    // place by wall position; outputs not on a wall go in a row below
    const index = this.d.connectors.indexOf(o.connector);
    const c = o.c ?? index + 1;
    const r = o.r ?? 6;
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

  /** Records the page's pixel ratio for captures. */
  protected override async prepare(cdp: CdpPipe, sessionId: string, o: NodeSpecOutput) {
    const r = await cdp.send<{ result: { value: number } }>('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true }, sessionId);
    this.view.set(o.connector, { dpr: r.result.value });
  }

  override async capture(o: NodeSpecOutput, maxW: number, maxH: number): Promise<{ mime: string; data: string; width: number; height: number }> {
    const { b, session } = this.browser(o);
    const { w, h } = this.size(o);
    const pageDpr = this.view.get(o.connector)?.dpr ?? this.scale;
    const scale = Math.min(maxW / w, maxH / h, 1);
    // The clip is in unzoomed pixels, where the zoomed page covers w×h × zoom; the image comes out at clip.scale ×
    // the screen's pixel ratio (pageDpr / zoom), so clip.scale = scale / pageDpr gives w×h × scale.
    const r = await b.cdp!.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 80, clip: { x: 0, y: 0, width: w * this.scale, height: h * this.scale, scale: scale / pageDpr } }, session);
    return { mime: 'image/jpeg', data: r.data, width: Math.round(w * scale), height: Math.round(h * scale) };
  }

  /** The page as captured above, plus a 32 × 18 PNG of it for the thumbnail. */
  override async frame(o: NodeSpecOutput, maxW: number, maxH: number): Promise<FrameImage> {
    const img = await this.capture(o, maxW, maxH);
    const { b, session } = this.browser(o);
    const { w, h } = this.size(o);
    const pageDpr = this.view.get(o.connector)?.dpr ?? this.scale;
    const tiny = await b.cdp!.send<{ data: string }>('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w * this.scale, height: h * this.scale, scale: THUMB_W / w / pageDpr } }, session);
    return { mime: 'image/jpeg', data: img.data, width: img.width, height: img.height, thumb: pngThumb(Buffer.from(tiny.data, 'base64')) };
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

