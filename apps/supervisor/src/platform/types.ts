import type { FieldAck, NodeSpec, NodeSpecOutput, ObservedOutput } from '@ove/spec-schema';
import type { z } from 'zod';
import type { FrameImage } from '../frames';

/** A raw record from the browser or the OS, before redaction and stamping. */
export type RawRecord = {
  source: 'console' | 'exception' | 'load' | 'crash' | 'kernel' | 'gpu' | 'display';
  level: 'debug' | 'info' | 'warning' | 'error' | 'critical';
  message: string;
  connector: string | null;
  time?: string;
};

export type HostMetrics = { uptime_s: number | null; cpu_pct: number | null; mem_pct: number | null; temp_c: number | null; disk_free_pct: number | null; clock_offset_ms: number | null };

/** What the supervisor needs from the machine. `LinuxPlatform` drives Chromium and systemd; `SimPlatform` is virtual. */
export interface Platform {
  readonly serial: string;
  readonly mac: string;
  imageVersion(): string;
  /** Apply outputs and policies; restart only outputs whose spec changed. One ack per field. */
  apply(spec: NodeSpec, previous: NodeSpec | null): Promise<z.infer<typeof FieldAck>[]>;
  outputs(spec: NodeSpec): Promise<z.infer<typeof ObservedOutput>[]>;
  metrics(): Promise<HostMetrics>;
  policyHash(): string | null;
  restartOutput(o: NodeSpecOutput): Promise<void>;
  reloadOutput(o: NodeSpecOutput): Promise<void>;
  identify(o: NodeSpecOutput, seconds: number): Promise<void>;
  blank(o: NodeSpecOutput): Promise<void>;
  capture(o: NodeSpecOutput, maxW: number, maxH: number): Promise<{ mime: string; data: string; width: number; height: number }>;
  /** A live frame: an image of what the output shows, at most maxW × maxH, with a 32 × 18 greyscale thumbnail to compare. */
  frame(o: NodeSpecOutput, maxW: number, maxH: number): Promise<FrameImage>;
  reboot(): Promise<void>;
  powerOff(): Promise<void>;
  showNotEnrolled(info: { serial: string; mac: string; fingerprint: string }): Promise<void>;
  onRecord(cb: (r: RawRecord) => void): void;
}
