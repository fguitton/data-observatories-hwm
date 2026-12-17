import { describe, expect, test } from 'bun:test';
import { decodeBinary, encodeBinary, frameProblem, muxBinary, unmuxBinary, type FrameHeader } from '../src';

const h: FrameHeader = { type: 'frame', output: 'n/DP-1', size: 'preview', taken_at: '2026-12-17T10:00:00Z', mime: 'image/webp', width: 320, height: 180, change: 0.5 };

describe('binary frames', () => {
  test('header and bytes round-trip, and survive the bridge wrapping them', () => {
    const body = new Uint8Array([0, 1, 2, 255, 254]);
    const msg = encodeBinary(h, body);
    const wrapped = muxBinary('stream-1', msg);
    const un = unmuxBinary(wrapped)!;
    expect(un.sid).toBe('stream-1');
    const d = decodeBinary(un.inner)!;
    expect(d.header).toEqual(h);
    expect([...d.body]).toEqual([...body]);
  });
  test('garbage is refused, not thrown', () => {
    expect(decodeBinary(new Uint8Array([0, 0]))).toBeNull();
    expect(decodeBinary(new Uint8Array([0, 0, 0, 50, 1, 2]))).toBeNull();
    expect(decodeBinary(new Uint8Array([0, 0, 0, 2, 0x7b, 0x7b]))).toBeNull();
    expect(unmuxBinary(new Uint8Array([2, 1, 65]))).toBeNull();
  });
  test('size limits depend on the frame size', () => {
    expect(frameProblem(h, 1000)).toBeNull();
    expect(frameProblem({ ...h, width: 1920, height: 1080 }, 1000)).toMatch(/larger than 960×540/);
    expect(frameProblem({ ...h, size: 'full', width: 1920, height: 1080 }, 1000)).toBeNull();
    expect(frameProblem({ ...h, size: 'full' }, 5 * 1024 * 1024)).toMatch(/bytes/);
    expect(frameProblem(h, 0)).toBe('empty frame');
  });
});
