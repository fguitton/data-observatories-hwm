// Device session protocol between nodes or bridges and the controller (02-architecture.md, data flows).
// One WebSocket per device. Nodes behind a bridge reach the controller through the bridge's multiplexed link,
// whose frames carry these messages untouched.
import { z } from 'zod';
import { Annotations, Id, Level, MachineFacts, Time } from '@ove/facility-api';
import { BridgeSpec, NodeSpec } from './specs';

export const DeviceKind = z.enum(['node', 'bridge']);

/** A one-shot act signed by the controller for one device. */
export const OperationEnvelope = z.object({
  op_id: z.string(),
  kind: z.enum(['wake', 'reboot', 'restart_output', 'reload_output', 'identify', 'panel_power', 'panel_input', 'room_power', 'capture', 'blank', 'node_off']),
  audience: Id,
  targets: z.array(Id).min(1),
  params: z.record(z.string(), z.unknown()),
  idempotency_key: z.string(),
  issued_at: Time,
  deadline: Time,
  signature: z.string().optional()
});
export type OperationEnvelope = z.infer<typeof OperationEnvelope>;

export const StepResult = z.object({ name: z.string(), status: z.enum(['pending', 'passed', 'failed', 'skipped']), at: Time.nullable().optional(), detail: z.string().nullable().optional(), target: Id.nullable().optional() });

export const ObservedOutput = z.object({
  output: Id,
  connector: z.string(),
  present: z.boolean(),
  mode: z.string().nullable(),
  url: z.string().nullable(),
  running: z.boolean().nullable(),
  loaded: z.boolean().nullable(),
  last_error: z.string().nullable(),
  crashes_24h: z.int().nullable(),
  last_crash_at: Time.nullable(),
  profile_present: z.boolean().nullable(),
  annotations: Annotations
});

export const NodeObserved = z.object({
  at: Time,
  boot_id: z.string(),
  image_version: z.string().nullable(),
  policy_hash: z.string().nullable(),
  uptime_s: z.int().nullable(),
  cpu_pct: z.number().nullable(),
  mem_pct: z.number().nullable(),
  temp_c: z.number().nullable(),
  disk_free_pct: z.number().nullable(),
  clock_offset_ms: z.number().nullable(),
  outputs: z.array(ObservedOutput)
});

export const ObservedPanel = z.object({
  panel: Id,
  reachable: z.boolean(),
  power: z.enum(['on', 'off', 'standby', 'warming', 'cooling', 'unknown']),
  input: z.string().nullable(),
  temp_c: z.number().nullable(),
  errors: z.array(z.string()),
  manual_change_since: Time.nullable()
});

export const BridgeObserved = z.object({
  at: Time,
  version: z.string(),
  uptime_s: z.int(),
  wan_ok: z.boolean(),
  buffer_bytes: z.int(),
  active: z.boolean(),
  panels: z.array(ObservedPanel),
  nodes: z.array(z.object({ node: Id, reachable: z.boolean() })),
  /** Legacy nodes observed through the adapter, reported on their behalf. */
  legacy: z.array(z.object({ node: Id, observed: NodeObserved.nullable(), connected: z.boolean() })).default([])
});

export const FieldAck = z.object({ field: z.string(), status: z.enum(['applied', 'failed']), reason: z.string().nullable().optional() });

/** Messages a device sends. */
export const DeviceMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), kind: DeviceKind, id: Id, public_key: z.string(), boot_id: z.string(), version: z.string(), schemas: z.array(z.int()), cached_generation: z.int().nullable(), facts: MachineFacts.optional() }),
  z.object({ type: z.literal('auth'), signature: z.string() }),
  z.object({ type: z.literal('ack'), generation: z.int(), fields: z.array(FieldAck) }),
  z.object({ type: z.literal('observed_node'), observed: NodeObserved }),
  z.object({ type: z.literal('observed_bridge'), observed: BridgeObserved }),
  z.object({ type: z.literal('op_update'), op_id: z.string(), done: z.boolean(), steps: z.array(StepResult), result: z.record(z.string(), z.unknown()).nullable().optional(), error: z.object({ code: z.string(), message: z.string() }).nullable().optional() }),
  z.object({ type: z.literal('event'), source: z.string(), level: Level, message: z.string().max(8192), output: Id.nullable().optional(), panel: Id.nullable().optional(), node: Id.nullable().optional(), time: Time }),
  // Live frames: images travel as binary messages (FrameHeader + bytes, see encodeFrame); this confirms an unchanged screen.
  z.object({ type: z.literal('frame_unchanged'), output: Id, checked_at: Time }),
  z.object({ type: z.literal('pong'), t: z.number() })
]);
export type DeviceMessage = z.infer<typeof DeviceMessage>;

/** Messages the controller sends. */
export const ControllerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('challenge'), nonce: z.string(), server_time: Time }),
  z.object({ type: z.literal('welcome'), server_time: Time, generation: z.int().nullable() }),
  z.object({ type: z.literal('reject'), reason: z.string() }),
  z.object({ type: z.literal('node_spec'), spec: NodeSpec }),
  z.object({ type: z.literal('bridge_spec'), spec: BridgeSpec }),
  z.object({ type: z.literal('operation'), envelope: OperationEnvelope }),
  /**
   * The outputs of this node someone is watching, and for how much longer (relative, so clocks need not agree).
   * The whole set each time: an output missing from it is no longer watched. While watched, the node also sends
   * full-size frames of the output.
   */
  z.object({ type: z.literal('frame_watch'), outputs: z.array(z.object({ output: Id, for_ms: z.int().min(0).max(300_000) })) }),
  z.object({ type: z.literal('ping'), t: z.number() })
]);
export type ControllerMessage = z.infer<typeof ControllerMessage>;

export const FRAME_MIME = z.enum(['image/jpeg', 'image/webp', 'image/png']);
/** Preview frames are small and always sent; full frames are sent only while someone watches the output. */
export const FrameSize = z.enum(['preview', 'full']);
export type FrameSize = z.infer<typeof FrameSize>;
export const FRAME_LIMITS = {
  preview: { width: 960, height: 540, bytes: 512 * 1024 },
  full: { width: 3840, height: 2160, bytes: 4 * 1024 * 1024 }
} as const;

/** The JSON header of a binary frame message: a new image of one output, sent when it changed enough. */
export const FrameHeader = z.object({
  type: z.literal('frame'),
  output: Id,
  size: FrameSize,
  taken_at: Time,
  mime: FRAME_MIME,
  width: z.int().min(1).max(FRAME_LIMITS.full.width),
  height: z.int().min(1).max(FRAME_LIMITS.full.height),
  /** How different the picture was from the last frame of this size sent, 0–1. */
  change: z.number().min(0).max(1)
});
export type FrameHeader = z.infer<typeof FrameHeader>;

/** Checks a decoded frame against the limits of its size; returns a reason when it does not fit. */
export function frameProblem(h: FrameHeader, bytes: number): string | null {
  const l = FRAME_LIMITS[h.size];
  if (h.width > l.width || h.height > l.height) return `${h.size} frame ${h.width}×${h.height} is larger than ${l.width}×${l.height}`;
  if (bytes > l.bytes) return `${h.size} frame of ${bytes} bytes is larger than ${l.bytes}`;
  if (bytes === 0) return 'empty frame';
  return null;
}

/**
 * Binary messages carry a JSON header and raw bytes, so images are not inflated by base64:
 * a 4-byte big-endian header length, the UTF-8 JSON header, then the body.
 */
export function encodeBinary(header: unknown, body: Uint8Array): Uint8Array {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + body.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(body, 4 + h.length);
  return out;
}
export function decodeBinary(buf: Uint8Array): { header: unknown; body: Uint8Array } | null {
  if (buf.length < 4) return null;
  const n = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(0);
  if (n > 64 * 1024 || 4 + n > buf.length) return null;
  try {
    return { header: JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n))), body: buf.subarray(4 + n) };
  } catch {
    return null;
  }
}

/**
 * Binary data of one node stream on a bridge's session: byte 0x01, the stream ID's length (one byte), the ID, then
 * the node's binary message untouched. The bridge never decodes the inner message.
 */
export function muxBinary(sid: string, inner: Uint8Array): Uint8Array {
  const id = new TextEncoder().encode(sid);
  if (id.length > 255) throw new Error('stream id too long');
  const out = new Uint8Array(2 + id.length + inner.length);
  out[0] = 1;
  out[1] = id.length;
  out.set(id, 2);
  out.set(inner, 2 + id.length);
  return out;
}
export function unmuxBinary(buf: Uint8Array): { sid: string; inner: Uint8Array } | null {
  if (buf.length < 2 || buf[0] !== 1 || buf.length < 2 + buf[1]!) return null;
  return { sid: new TextDecoder().decode(buf.subarray(2, 2 + buf[1]!)), inner: buf.subarray(2 + buf[1]!) };
}

/** The string a device signs to prove its key: binds the nonce to the device ID. */
export function authPayload(id: string, nonce: string): string {
  return `ove-hwm-auth|${id}|${nonce}`;
}

/** Bridge ↔ controller multiplexing frames: each node session is one stream. The bridge never parses `data`. */
export const MuxFrame = z.discriminatedUnion('t', [
  z.object({ t: z.literal('open'), sid: z.string(), remote: z.string() }),
  z.object({ t: z.literal('data'), sid: z.string(), data: z.string() }),
  z.object({ t: z.literal('close'), sid: z.string(), reason: z.string().optional() })
]);
export type MuxFrame = z.infer<typeof MuxFrame>;

/** Telemetry record as produced by a supervisor or bridge, before the ingest service adds topology. */
export const TelemetryRecord = z.object({
  time: Time,
  source: z.enum(['console', 'exception', 'load', 'crash', 'kernel', 'gpu', 'display', 'panel', 'bridge']),
  level: Level,
  message: z.string().max(8192),
  node: Id.nullable(),
  output: Id.nullable(),
  connector: z.string().nullable(),
  panel: Id.nullable(),
  spec_generation: z.int().nullable(),
  annotations: Annotations,
  boot_id: z.string().nullable(),
  seq: z.int().nullable(),
  clock_offset_ms: z.number().nullable()
});
export type TelemetryRecord = z.infer<typeof TelemetryRecord>;

/** A batch is signed by the producer's key; the ingest service checks it against the enrolled fingerprint. */
export const TelemetryBatch = z.object({
  producer: Id,
  producer_kind: DeviceKind,
  sent_at: Time,
  dropped: z.int().min(0),
  records: z.array(TelemetryRecord).max(5000),
  signature: z.string().optional()
});
export type TelemetryBatch = z.infer<typeof TelemetryBatch>;

/** The short code of a key's fingerprint, shown on a machine that is not enrolled and next to it in the console. */
export function enrolmentCode(fp: string): string {
  const hex = fp.replace(/^sha256:/, '').toUpperCase();
  return `${hex.slice(0, 3)}-${hex.slice(3, 6)}`;
}

/** A node id from a host name: lower case, letters, digits and dashes (`OBS-PC-07.lab` → `obs-pc-07`). */
export function nodeIdFromHostname(hostname: string): string {
  const id = hostname.split('.')[0]!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return /^[a-z0-9]/.test(id) ? id : `node-${id || 'unknown'}`;
}
