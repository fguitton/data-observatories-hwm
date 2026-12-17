import { describe, expect, test } from 'bun:test';
import { DriverError, MdcFrameParser, buildMdcFrame, buildMdcReply, checkMdcReply } from '../src/index';

describe('MDC frame', () => {
  test('builds a power query with the checksum of the bytes after 0xAA', () => {
    expect(Array.from(buildMdcFrame(0x11, 0x01))).toEqual([0xaa, 0x11, 0x01, 0x00, 0x12]);
    expect(Array.from(buildMdcFrame(0x11, 0x02, [1]))).toEqual([0xaa, 0x11, 0x02, 0x01, 0x01, 0x15]);
    // checksum wraps mod 256
    expect(buildMdcFrame(0xff, 0xff, [0xff]).at(-1)).toBe((0xff + 0xff + 1 + 0xff) & 0xff);
  });

  test('rejects out-of-range bytes', () => {
    expect(() => buildMdcFrame(0x12, 1, [256])).toThrow(RangeError);
    expect(() => buildMdcFrame(0x12, 300)).toThrow(RangeError);
  });

  test('parses a whole reply', () => {
    const p = new MdcFrameParser();
    p.push(buildMdcReply(1, true, 0x11, [1]));
    const item = p.next()!;
    expect(item.ok).toBe(true);
    expect(Array.from(checkMdcReply(item, 1, 0x11))).toEqual([1]);
    expect(p.next()).toBeUndefined();
  });

  test('parses a reply fed one byte at a time', () => {
    const p = new MdcFrameParser();
    const bytes = buildMdcReply(7, true, 0x14, [0x25]);
    for (let i = 0; i < bytes.length - 1; i++) {
      p.push([bytes[i]!]);
      expect(p.next()).toBeUndefined();
    }
    p.push([bytes.at(-1)!]);
    expect(Array.from(checkMdcReply(p.next()!, 7, 0x14))).toEqual([0x25]);
  });

  test('parses several frames in one read, skipping leading noise', () => {
    const a = buildMdcReply(1, true, 0x11, [0]);
    const b = buildMdcReply(2, true, 0x11, [1]);
    const p = new MdcFrameParser();
    p.push([0x00, 0x13, ...a, ...b.slice(0, 3)]);
    p.push(b.slice(3));
    const items = p.drain();
    expect(items).toHaveLength(2);
    expect(Array.from(checkMdcReply(items[0]!, 1, 0x11))).toEqual([0]);
    expect(Array.from(checkMdcReply(items[1]!, 2, 0x11))).toEqual([1]);
  });

  test('reports a bad checksum and resyncs on the next frame', () => {
    const bad = buildMdcReply(1, true, 0x11, [1]);
    bad[bad.length - 1]! ^= 0xff;
    const p = new MdcFrameParser();
    p.push([...bad, ...buildMdcReply(1, true, 0x11, [0])]);
    const [first, second] = p.drain();
    expect(first!.ok).toBe(false);
    expect(() => checkMdcReply(first!, 1, 0x11)).toThrow(/checksum/);
    expect(Array.from(checkMdcReply(second!, 1, 0x11))).toEqual([0]);
  });

  test('reports a bad header', () => {
    const p = new MdcFrameParser();
    p.push([0xaa, 0x11, 0x01, 0x00, 0x12]); // a command, not a reply
    const item = p.next()!;
    expect(item.ok).toBe(false);
    expect(() => checkMdcReply(item, 1, 0x11)).toThrow(/header/);
  });

  test('rejects a reply from the wrong id or to the wrong command', () => {
    const p = new MdcFrameParser();
    p.push(buildMdcReply(2, true, 0x11, [1]));
    p.push(buildMdcReply(1, true, 0x14, [0x21]));
    const [wrongId, wrongCmd] = p.drain();
    expect(() => checkMdcReply(wrongId!, 1, 0x11)).toThrow(/id 2, expected 1/);
    expect(() => checkMdcReply(wrongCmd!, 1, 0x11)).toThrow(/command 0x14/);
  });

  test('maps a NAK to DriverError nak', () => {
    const p = new MdcFrameParser();
    p.push(buildMdcReply(1, false, 0x14, [0x01]));
    try {
      checkMdcReply(p.next()!, 1, 0x14);
      throw new Error('expected a NAK');
    } catch (err) {
      expect(err).toBeInstanceOf(DriverError);
      expect((err as DriverError).code).toBe('nak');
    }
  });

  test('command parser decodes requests', () => {
    const p = new MdcFrameParser('command');
    p.push(buildMdcFrame(0x14, 3, [0x21]));
    const item = p.next()!;
    expect(item.ok && item.frame).toEqual({ type: 0x14, id: 3, data: Uint8Array.of(0x21) });
  });
});
