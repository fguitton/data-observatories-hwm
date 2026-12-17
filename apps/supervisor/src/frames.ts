// Live frames: every output is captured every few seconds, and a frame goes to the controller only when it differs
// enough from the last one sent. Between frames the node confirms, now and then, that the screen is unchanged, so the
// controller can tell a still screen from a silent node. Comparison uses a 32×18 greyscale thumbnail of each capture.
// Platforms grab each screen once, at the pixels it draws; the thumbnail, the preview and the full-size frame are all
// made from that one grab here, so a platform never has to render the screen at another size to capture it.
import { deflateSync, inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';

export const THUMB_W = 32;
export const THUMB_H = 18;

/** An image as RGB pixels, 3 bytes per pixel, rows top to bottom: what a platform's screen grab returns. */
export type Raster = { width: number; height: number; rgb: Uint8Array };
/** An encoded image ready to send. */
export type EncodedImage = { mime: 'image/jpeg'; data: Uint8Array; width: number; height: number };

export type FrameOptions = {
  /** How often each output is captured (default 2 s). */
  intervalMs?: number;
  /** How often a watched output is captured (default 1 s). */
  watchIntervalMs?: number;
  /** Largest preview sent (default 320 × 180; at most 960 × 540). */
  maxW?: number;
  maxH?: number;
  /** Largest full-size frame, sent only while watched (default the output's mode; at most 3840 × 2160). */
  fullMaxW?: number;
  fullMaxH?: number;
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

/**
 * Resamples to exactly w × h by averaging the source pixels each target pixel covers (a box filter): cheap, and
 * free of the aliasing nearest-neighbour gives text and thin lines when shrinking a lot.
 */
function resizeTo(r: Raster, w: number, h: number): Raster {
  if (w === r.width && h === r.height) return r;
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * r.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * r.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * r.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * r.width) / w));
      let rs = 0, gs = 0, bs = 0;
      for (let sy = y0; sy < y1; sy++) {
        let i = (sy * r.width + x0) * 3;
        for (let sx = x0; sx < x1; sx++, i += 3) {
          rs += r.rgb[i]!;
          gs += r.rgb[i + 1]!;
          bs += r.rgb[i + 2]!;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const o = (y * w + x) * 3;
      out[o] = Math.round(rs / n);
      out[o + 1] = Math.round(gs / n);
      out[o + 2] = Math.round(bs / n);
    }
  }
  return { width: w, height: h, rgb: out };
}

/** Shrinks to fit within maxW × maxH, keeping the aspect ratio; never enlarges. */
export function downscale(r: Raster, maxW: number, maxH: number): Raster {
  const k = Math.min(1, maxW / r.width, maxH / r.height);
  return k >= 1 ? r : resizeTo(r, Math.max(1, Math.round(r.width * k)), Math.max(1, Math.round(r.height * k)));
}

/** The 32 × 18 greyscale (Rec. 601 luma) thumbnail two captures are compared by. */
export function thumbOf(r: Raster): Uint8Array {
  const t = resizeTo(r, THUMB_W, THUMB_H);
  const out = new Uint8Array(THUMB_W * THUMB_H);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(0.299 * t.rgb[i * 3]! + 0.587 * t.rgb[i * 3 + 1]! + 0.114 * t.rgb[i * 3 + 2]!);
  return out;
}

/** JPEG, in plain JavaScript (jpeg-js), so the compiled supervisor needs no native image library on any OS. */
export function encodeJpeg(r: Raster, quality: number): EncodedImage {
  const rgba = new Uint8Array(r.width * r.height * 4);
  for (let i = 0, j = 0; i < r.rgb.length; i += 3, j += 4) {
    rgba[j] = r.rgb[i]!;
    rgba[j + 1] = r.rgb[i + 1]!;
    rgba[j + 2] = r.rgb[i + 2]!;
    rgba[j + 3] = 255;
  }
  const out = jpeg.encode({ data: rgba, width: r.width, height: r.height }, quality);
  return { mime: 'image/jpeg', data: new Uint8Array(out.data), width: r.width, height: r.height };
}

/** Decodes an 8-bit, non-interlaced RGB or RGBA PNG (what Chrome's DevTools screenshot returns). */
export function decodePng(png: Uint8Array): Raster {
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
      if (body[12] !== 0) throw new Error('PNG: interlaced images are not supported');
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
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[row + x - channels]! : 0;
      const b = y > 0 ? px[row - stride + x]! : 0;
      let v = src[x]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const c = x >= channels && y > 0 ? px[row - stride + x - channels]! : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[row + x] = v & 0xff;
    }
  }
  if (channels === 3) return { width: w, height: h, rgb: px };
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; j < px.length; i += 3, j += 4) {
    rgb[i] = px[j]!;
    rgb[i + 1] = px[j + 1]!;
    rgb[i + 2] = px[j + 2]!;
  }
  return { width: w, height: h, rgb };
}

/** Decodes a binary PPM (P6), what the compositor's screen copy writes with `-t ppm`. */
export function decodePpm(ppm: Uint8Array): Raster {
  const text = new TextDecoder('latin1').decode(ppm.subarray(0, 64));
  const m = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+(\d+)\s/.exec(text);
  if (!m) throw new Error('not a binary PPM');
  const [w, h] = [Number(m[1]), Number(m[2])];
  return { width: w, height: h, rgb: ppm.subarray(m[0].length, m[0].length + w * h * 3) };
}

export const pngThumb = (png: Uint8Array) => thumbOf(decodePng(png));
export const ppmThumb = (ppm: Uint8Array) => thumbOf(decodePpm(ppm));

/** A flat colour with a darker 2-pixel border: the virtual platform's stand-in for a screen. */
export function solidRaster(w: number, h: number, [r, g, b]: [number, number, number]): Raster {
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const edge = x < 2 || y < 2 || x >= w - 2 || y >= h - 2;
      const i = (y * w + x) * 3;
      rgb[i] = edge ? r >> 1 : r;
      rgb[i + 1] = edge ? g >> 1 : g;
      rgb[i + 2] = edge ? b >> 1 : b;
    }
  return { width: w, height: h, rgb };
}

/** A tiny RGB PNG (tests). */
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
      watchIntervalMs: Math.min(o.intervalMs ?? 2000, o.watchIntervalMs ?? 1000),
      maxW: Math.min(960, o.maxW ?? 320),
      maxH: Math.min(540, o.maxH ?? 180),
      fullMaxW: Math.min(3840, o.fullMaxW ?? 3840),
      fullMaxH: Math.min(2160, o.fullMaxH ?? 2160),
      meanThreshold: o.meanThreshold ?? 0.004,
      cellThreshold: o.cellThreshold ?? 0.12,
      confirmEveryMs: o.confirmEveryMs ?? 30000
    };
  }

  reset() {
    this.sent.clear();
  }

  forget(key: string) {
    this.sent.delete(key);
  }

  /**
   * `send` with the measured change, `confirm` when unchanged but due for a confirmation, or `skip`.
   * `output` is the key compared against: the output for previews, `<output>#full` for full-size frames.
   */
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
