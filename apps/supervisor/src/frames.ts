// Live frames: every output is captured every few seconds, and a frame goes to the controller only when it differs
// enough from the last one sent. Between frames the node confirms, now and then, that the screen is unchanged, so the
// controller can tell a still screen from a silent node. Comparison uses a 32×18 greyscale thumbnail of each capture.
import { deflateSync, inflateSync } from 'node:zlib';

export const THUMB_W = 32;
export const THUMB_H = 18;

export type FrameImage = { mime: 'image/jpeg' | 'image/webp' | 'image/png'; data: string; width: number; height: number; thumb: Uint8Array };

export type FrameOptions = {
  /** How often each output is captured (default 2 s). */
  intervalMs?: number;
  /** Largest image sent (default 480 × 270, the size Vizzy uses; at most 960 × 540). */
  maxW?: number;
  maxH?: number;
  /** Send when the mean difference reaches this (0–1, default 0.004)… */
  meanThreshold?: number;
  /** …or when any thumbnail cell changes by this much (0–1, default 0.12): a small window or overlay appearing. */
  cellThreshold?: number;
  /** Confirm an unchanged screen at least this often (default 30 s). */
  confirmEveryMs?: number;
};

/** Mean and largest absolute difference of two thumbnails, each 0–1. */
export function thumbDiff(a: Uint8Array, b: Uint8Array): { mean: number; max: number } {
  if (a.length !== b.length) return { mean: 1, max: 1 };
  let sum = 0;
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i]! - b[i]!);
    sum += d;
    if (d > max) max = d;
  }
  return { mean: sum / a.length / 255, max: max / 255 };
}

/** Greyscale (Rec. 601 luma) of interleaved RGB or RGBA pixels. */
function toGrey(px: Uint8Array, w: number, h: number, channels: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = Math.round(0.299 * px[i * channels]! + 0.587 * px[i * channels + 1]! + 0.114 * px[i * channels + 2]!);
  return out;
}

/** Nearest-neighbour resample of a greyscale image to the thumbnail size, in case the source is not exactly 32 × 18. */
function resample(grey: Uint8Array, w: number, h: number): Uint8Array {
  if (w === THUMB_W && h === THUMB_H) return grey;
  const out = new Uint8Array(THUMB_W * THUMB_H);
  for (let y = 0; y < THUMB_H; y++) for (let x = 0; x < THUMB_W; x++) out[y * THUMB_W + x] = grey[Math.min(h - 1, Math.floor(((y + 0.5) * h) / THUMB_H)) * w + Math.min(w - 1, Math.floor(((x + 0.5) * w) / THUMB_W))]!;
  return out;
}

/** Greyscale thumbnail from an 8-bit RGB or RGBA PNG (what Chrome's DevTools screenshot returns). */
export function pngThumb(png: Uint8Array): Uint8Array {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let off = 8;
  let w = 0;
  let h = 0;
  let colorType = 2;
  const idat: Uint8Array[] = [];
  while (off < png.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    const body = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = view.getUint32(off + 8);
      h = view.getUint32(off + 12);
      if (body[8] !== 8) throw new Error('PNG: only 8-bit images');
      colorType = body[9]!;
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`PNG: unsupported colour type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[y * stride + x - channels]! : 0;
      const b = y > 0 ? px[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y > 0 ? px[(y - 1) * stride + x - channels]! : 0;
      let v = src[x]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = v & 0xff;
    }
  }
  return resample(toGrey(px, w, h, channels), w, h);
}

/** Greyscale thumbnail from a binary PPM (P6), what the compositor's screen copy writes with `-t ppm`. */
export function ppmThumb(ppm: Uint8Array): Uint8Array {
  const text = new TextDecoder('latin1').decode(ppm.subarray(0, 64));
  const m = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+(\d+)\s/.exec(text);
  if (!m) throw new Error('not a binary PPM');
  const [w, h] = [Number(m[1]), Number(m[2])];
  return resample(toGrey(ppm.subarray(m[0].length), w, h, 3), w, h);
}

/** A tiny RGB PNG, for the virtual platform's frames. */
export function encodePng(w: number, h: number, rgb: (x: number, y: number) => [number, number, number]): Uint8Array {
  const raw = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = rgb(x, y);
      raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
    }
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, 'latin1');
    body.copy(out, 8);
    out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, 8 + body.length)) >>> 0, 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

type Sent = { thumb: Uint8Array; confirmedAt: number };

/**
 * Decides, per output, whether a capture is worth sending. `reset()` forgets what was sent (a new session: the
 * controller may have restarted and lost its frames), so the next capture of every output is sent whole.
 */
export class FrameWatcher {
  private sent = new Map<string, Sent>();
  readonly opts: Required<FrameOptions>;

  constructor(o: FrameOptions = {}) {
    this.opts = {
      intervalMs: o.intervalMs ?? 2000,
      maxW: Math.min(960, o.maxW ?? 480),
      maxH: Math.min(540, o.maxH ?? 270),
      meanThreshold: o.meanThreshold ?? 0.004,
      cellThreshold: o.cellThreshold ?? 0.12,
      confirmEveryMs: o.confirmEveryMs ?? 30000
    };
  }

  reset() {
    this.sent.clear();
  }

  forget(output: string) {
    this.sent.delete(output);
  }

  /** `send` with the measured change, `confirm` when unchanged but due for a confirmation, or `skip`. */
  decide(output: string, thumb: Uint8Array, now: number): { action: 'send'; change: number } | { action: 'confirm' } | { action: 'skip' } {
    const prev = this.sent.get(output);
    if (!prev) {
      this.sent.set(output, { thumb, confirmedAt: now });
      return { action: 'send', change: 1 };
    }
    const d = thumbDiff(prev.thumb, thumb);
    if (d.mean >= this.opts.meanThreshold || d.max >= this.opts.cellThreshold) {
      this.sent.set(output, { thumb, confirmedAt: now });
      return { action: 'send', change: Math.round(d.mean * 10000) / 10000 };
    }
    if (now - prev.confirmedAt >= this.opts.confirmEveryMs) {
      prev.confirmedAt = now;
      return { action: 'confirm' };
    }
    return { action: 'skip' };
  }
}
