import { describe, expect, test } from 'bun:test';
import { decodePng, downscale, encodeJpeg, encodePng, FrameWatcher, pngThumb, ppmThumb, solidRaster, THUMB_H, THUMB_W, thumbDiff, thumbOf } from '../src/frames';
import jpeg from 'jpeg-js';

const flat = (v: number) => new Uint8Array(THUMB_W * THUMB_H).fill(v);

describe('thumbnails', () => {
  test('a PNG decodes to a 32×18 greyscale thumbnail, whatever its size', () => {
    const png = encodePng(96, 54, (x) => (x < 48 ? [255, 255, 255] : [0, 0, 0]));
    const t = pngThumb(png);
    expect(t.length).toBe(THUMB_W * THUMB_H);
    expect(t[0]).toBe(255);
    expect(t[THUMB_W - 1]).toBe(0);
  });

  test('all PNG row filters decode (Chrome uses them)', async () => {
    // a gradient makes zlib-level encoders pick non-zero filters; check against a known image from sharp-free means:
    // encode with filter 0 ourselves, then re-filter each row with Paeth and compare decodes
    const w = 32, h = 18;
    const pix = (x: number, y: number): [number, number, number] => [x * 7, y * 13, (x * y) % 256];
    const base = pngThumb(encodePng(w, h, pix));
    const { deflateSync, inflateSync } = await import('node:zlib');
    const png = Buffer.from(encodePng(w, h, pix));
    // rewrite IDAT with each filter type in turn on successive rows
    const idatAt = png.indexOf(Buffer.from('IDAT')) - 4;
    const len = png.readUInt32BE(idatAt);
    const raw = inflateSync(png.subarray(idatAt + 8, idatAt + 8 + len));
    const stride = w * 3;
    const orig = (y: number, x: number) => raw[y * (stride + 1) + 1 + x]!;
    const out = Buffer.alloc(raw.length);
    for (let y = 0; y < h; y++) {
      const f = y % 5;
      out[y * (stride + 1)] = f;
      for (let x = 0; x < stride; x++) {
        const a = x >= 3 ? orig(y, x - 3) : 0, b = y > 0 ? orig(y - 1, x) : 0, c = x >= 3 && y > 0 ? orig(y - 1, x - 3) : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]!;
        out[y * (stride + 1) + 1 + x] = (orig(y, x) - pred) & 0xff;
      }
    }
    const body = deflateSync(out);
    const chunk = Buffer.alloc(12 + body.length);
    chunk.writeUInt32BE(body.length, 0);
    chunk.write('IDAT', 4, 'latin1');
    body.copy(chunk, 8);
    chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, 8 + body.length)) >>> 0, 8 + body.length);
    const filtered = Buffer.concat([png.subarray(0, idatAt), chunk, png.subarray(idatAt + 12 + len)]);
    expect([...pngThumb(filtered)]).toEqual([...base]);
  });

  test('a binary PPM decodes too', () => {
    const w = 64, h = 36;
    const header = Buffer.from(`P6\n${w} ${h}\n255\n`, 'latin1');
    const px = Buffer.alloc(w * h * 3, 0);
    for (let i = 0; i < w * h; i++) if (i % w < 32) px.fill(200, i * 3, i * 3 + 3);
    const t = ppmThumb(Buffer.concat([header, px]));
    expect(t[0]).toBe(200);
    expect(t[THUMB_W - 1]).toBe(0);
  });

  test('shrinking averages pixels, keeps the aspect ratio and never enlarges', () => {
    // a 4-pixel checkerboard averages to grey, where nearest-neighbour would pick one colour
    const w = 64, h = 36;
    const r = { width: w, height: h, rgb: new Uint8Array(w * h * 3) };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) r.rgb.fill((x + y) % 2 ? 255 : 0, (y * w + x) * 3, (y * w + x) * 3 + 3);
    const s = downscale(r, 32, 32);
    expect([s.width, s.height]).toEqual([32, 18]);
    expect(Math.abs(s.rgb[0]! - 128)).toBeLessThanOrEqual(1);
    expect(downscale(r, 1000, 1000)).toBe(r);
    expect(thumbOf(r)[0]).toBe(128);
  });

  test('JPEG encoding round-trips to the same picture', () => {
    const r = solidRaster(320, 180, [200, 40, 40]);
    const j = encodeJpeg(r, 80);
    expect(j).toMatchObject({ mime: 'image/jpeg', width: 320, height: 180 });
    const back = jpeg.decode(j.data, { useTArray: true });
    const mid = (90 * 320 + 160) * 4;
    expect(Math.abs(back.data[mid]! - 200)).toBeLessThan(6);
    expect(Math.abs(back.data[mid + 1]! - 40)).toBeLessThan(6);
  });

  test('RGBA PNGs (Chrome screenshots) decode to RGB', () => {
    // re-encode an RGB PNG as RGBA by hand
    const { deflateSync } = require('node:zlib');
    const w = 4, h = 2;
    const raw = Buffer.alloc(h * (w * 4 + 1));
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([10 * x, 20 * y, 30, 255], y * (w * 4 + 1) + 1 + x * 4);
    const base = Buffer.from(encodePng(w, h, () => [0, 0, 0]));
    const ihdrAt = base.indexOf(Buffer.from('IHDR')) - 4;
    base[ihdrAt + 8 + 9] = 6; // colour type RGBA
    base.writeUInt32BE(Bun.hash.crc32(base.subarray(ihdrAt + 4, ihdrAt + 8 + 13)) >>> 0, ihdrAt + 8 + 13);
    const idatAt = base.indexOf(Buffer.from('IDAT')) - 4;
    const body = deflateSync(raw);
    const chunk = Buffer.alloc(12 + body.length);
    chunk.writeUInt32BE(body.length, 0);
    chunk.write('IDAT', 4, 'latin1');
    body.copy(chunk, 8);
    chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, 8 + body.length)) >>> 0, 8 + body.length);
    const png = Buffer.concat([base.subarray(0, idatAt), chunk, base.subarray(idatAt + 12 + base.readUInt32BE(idatAt))]);
    const r = decodePng(png);
    expect([r.width, r.height]).toEqual([4, 2]);
    expect([...r.rgb.subarray((1 * w + 3) * 3, (1 * w + 3) * 3 + 3)]).toEqual([30, 20, 30]);
  });

  test('difference: mean and largest cell, 0–1', () => {
    expect(thumbDiff(flat(10), flat(10))).toEqual({ mean: 0, max: 0 });
    const b = flat(10);
    b[5] = 10 + 51;
    const d = thumbDiff(flat(10), b);
    expect(d.max).toBeCloseTo(0.2);
    expect(d.mean).toBeCloseTo(0.2 / (THUMB_W * THUMB_H));
  });
});

describe('FrameWatcher', () => {
  test('sends the first frame, skips the same picture, confirms it now and then, sends a change', () => {
    const w = new FrameWatcher({ confirmEveryMs: 1000 });
    expect(w.decide('o', flat(50), 0)).toEqual({ action: 'send', change: 1 });
    expect(w.decide('o', flat(50), 400).action).toBe('skip');
    expect(w.decide('o', flat(51), 800).action).toBe('skip'); // below both thresholds
    expect(w.decide('o', flat(51), 1000).action).toBe('confirm');
    expect(w.decide('o', flat(51), 1500).action).toBe('skip');
    const d = w.decide('o', flat(60), 1600);
    expect(d.action).toBe('send');
  });

  test('a small area changing a lot counts: one cell past the cell threshold', () => {
    const w = new FrameWatcher();
    w.decide('o', flat(0), 0);
    const t = flat(0);
    t[100] = 200;
    expect(w.decide('o', t, 100).action).toBe('send');
  });

  test('reset sends every output again (a new session)', () => {
    const w = new FrameWatcher();
    w.decide('a', flat(1), 0);
    w.decide('b', flat(1), 0);
    w.reset();
    expect(w.decide('a', flat(1), 10).action).toBe('send');
    expect(w.decide('b', flat(1), 10).action).toBe('send');
  });

  test('sizes are capped at 960 × 540', () => {
    expect(new FrameWatcher({ maxW: 4000, maxH: 4000 }).opts).toMatchObject({ maxW: 960, maxH: 540 });
  });
});
