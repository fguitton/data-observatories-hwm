import { DriverError } from '../errors';
import type { StreamReader } from '../net/tcp';

export const MDC_HEADER = 0xaa;
export const MDC_REPLY = 0xff;
export const MDC_ACK = 0x41; // 'A'
export const MDC_NAK = 0x4e; // 'N'

export const MDC_CMD = {
  status: 0x00,
  displayStatus: 0x0d,
  power: 0x11,
  volume: 0x12,
  input: 0x14,
} as const;

/** A raw frame: `0xAA type id len data… checksum`. `type` is the command, or 0xFF in a reply. */
export type MdcFrame = { type: number; id: number; data: Uint8Array };

export type MdcParseItem = { ok: true; frame: MdcFrame } | { ok: false; error: string };

export type MdcReply = { id: number; ack: boolean; rcmd: number; values: Uint8Array };

function checksum(bytes: ArrayLike<number>, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += bytes[i]!;
  return sum & 0xff;
}

function assertByte(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError(`MDC ${name} out of range: ${value}`);
}

/** Builds a frame; checksum = sum of the bytes after 0xAA, mod 256. */
export function buildMdcFrame(type: number, id: number, data: ArrayLike<number> = []): Uint8Array {
  assertByte('command', type);
  assertByte('id', id);
  if (data.length > 0xff) throw new RangeError(`MDC data too long: ${data.length}`);
  const out = new Uint8Array(data.length + 5);
  out[0] = MDC_HEADER;
  out[1] = type;
  out[2] = id;
  out[3] = data.length;
  for (let i = 0; i < data.length; i++) {
    assertByte('data', data[i]!);
    out[4 + i] = data[i]!;
  }
  out[out.length - 1] = checksum(out, 1, out.length - 1);
  return out;
}

/** Builds a reply frame as a panel would: `0xAA 0xFF id len A|N rcmd values… checksum`. */
export function buildMdcReply(id: number, ack: boolean, rcmd: number, values: ArrayLike<number> = []): Uint8Array {
  return buildMdcFrame(MDC_REPLY, id, [ack ? MDC_ACK : MDC_NAK, rcmd, ...Array.from(values)]);
}

/**
 * Streaming frame parser. Handles partial reads and several frames per read.
 * Bytes before a 0xAA are skipped; a bad header or checksum yields an error item and the parser resyncs.
 * With `expect: 'reply'` the byte after 0xAA must be 0xFF and the data must hold at least A|N and r-cmd.
 */
export class MdcFrameParser implements StreamReader<MdcParseItem> {
  private buf: number[] = [];
  private out: MdcParseItem[] = [];

  constructor(private expect: 'reply' | 'command' = 'reply') {}

  push(chunk: ArrayLike<number>): void {
    for (let i = 0; i < chunk.length; i++) this.buf.push(chunk[i]!);
    this.parse();
  }

  next(): MdcParseItem | undefined {
    return this.out.shift();
  }

  /** Returns every item parsed so far. */
  drain(): MdcParseItem[] {
    return this.out.splice(0);
  }

  private parse(): void {
    for (;;) {
      const start = this.buf.indexOf(MDC_HEADER);
      if (start < 0) {
        this.buf.length = 0;
        return;
      }
      if (start > 0) this.buf.splice(0, start);
      if (this.buf.length < 2) return;
      const type = this.buf[1]!;
      if (this.expect === 'reply' && type !== MDC_REPLY) {
        this.out.push({ ok: false, error: `bad reply header 0x${hex(type)}` });
        this.buf.shift();
        continue;
      }
      if (this.buf.length < 4) return;
      const len = this.buf[3]!;
      if (this.expect === 'reply' && len < 2) {
        this.out.push({ ok: false, error: `reply length ${len} too short` });
        this.buf.shift();
        continue;
      }
      const total = len + 5;
      if (this.buf.length < total) return;
      const sum = checksum(this.buf, 1, total - 1);
      if (sum !== this.buf[total - 1]) {
        this.out.push({ ok: false, error: `bad checksum 0x${hex(this.buf[total - 1]!)}, expected 0x${hex(sum)}` });
        this.buf.splice(0, total);
        continue;
      }
      const frame = { type, id: this.buf[2]!, data: Uint8Array.from(this.buf.slice(4, total - 1)) };
      this.buf.splice(0, total);
      this.out.push({ ok: true, frame });
    }
  }
}

/** Decodes a reply frame and checks it answers `cmd` sent to `id`. Returns the values after r-cmd. */
export function checkMdcReply(item: MdcParseItem, id: number, cmd: number): Uint8Array {
  if (!item.ok) throw new DriverError('protocol', `MDC: ${item.error}`);
  const { frame } = item;
  if (frame.type !== MDC_REPLY) throw new DriverError('protocol', `MDC: not a reply (0x${hex(frame.type)})`);
  const ackByte = frame.data[0];
  const rcmd = frame.data[1];
  if (ackByte === undefined || rcmd === undefined) throw new DriverError('protocol', 'MDC: reply too short');
  if (frame.id !== id) throw new DriverError('protocol', `MDC: reply from id ${frame.id}, expected ${id}`);
  if (rcmd !== cmd) throw new DriverError('protocol', `MDC: reply to command 0x${hex(rcmd)}, expected 0x${hex(cmd)}`);
  const values = frame.data.slice(2);
  if (ackByte === MDC_NAK) {
    const code = values[0];
    throw new DriverError('nak', `MDC: id ${id} refused command 0x${hex(cmd)}${code === undefined ? '' : ` (error 0x${hex(code)})`}`);
  }
  if (ackByte !== MDC_ACK) throw new DriverError('protocol', `MDC: bad ack byte 0x${hex(ackByte)}`);
  return values;
}

export function hex(byte: number): string {
  return byte.toString(16).padStart(2, '0');
}
