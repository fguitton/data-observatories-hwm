// Live frames (docs/live-frames.md): the latest picture of each output, kept in memory only. Nodes push a frame when
// their output changed enough and confirm now and then that it has not; nothing here touches the store or the disk.
import type { Frame } from '@ove/facility-api';
import type { Ctx } from './context';

type Entry = {
  output: string;
  node: string;
  taken_at: string;
  checked_at: string;
  checkedMs: number;
  receivedMs: number;
  width: number;
  height: number;
  mime: Frame['mime'];
  data: Buffer;
  version: number;
  change: number;
};

export type FrameOptions = {
  /** A frame with no confirmation for this long is stale (default 90 s: three missed confirmations). */
  staleAfterMs?: number;
  /** Frames for one output closer together than this are dropped (default 250 ms): a guard, not the node's pace. */
  minGapMs?: number;
};

export class FrameStore {
  private frames = new Map<string, Entry>();
  private offline = new Set<string>();
  private version = 0;
  private staleAfterMs: number;
  private minGapMs: number;

  constructor(private ctx: Ctx, o: FrameOptions = {}) {
    this.staleAfterMs = o.staleAfterMs ?? 90_000;
    this.minGapMs = o.minGapMs ?? 250;
  }

  private now() {
    return this.ctx.clock().getTime();
  }

  /** A node may only send frames for its own outputs, as they are in the current topology. */
  private owns(node: string, output: string) {
    return this.ctx.topo?.outputs.get(output)?.node === node;
  }

  put(node: string, m: { output: string; taken_at: string; mime: Frame['mime']; width: number; height: number; data: string; change: number }): boolean {
    if (!this.owns(node, m.output)) return false;
    const prev = this.frames.get(m.output);
    const now = this.now();
    if (prev && now - prev.receivedMs < this.minGapMs) return false;
    const e: Entry = { output: m.output, node, taken_at: m.taken_at, checked_at: m.taken_at, checkedMs: now, receivedMs: now, width: m.width, height: m.height, mime: m.mime, data: Buffer.from(m.data, 'base64'), version: ++this.version, change: m.change };
    this.frames.set(m.output, e);
    this.ctx.bus.publish('state', 'frame', this.public(e));
    return true;
  }

  confirm(node: string, output: string, checkedAt: string) {
    const e = this.frames.get(output);
    if (!e || e.node !== node) return;
    e.checked_at = checkedAt;
    e.checkedMs = this.now();
    this.ctx.bus.publish('state', 'frame', this.public(e));
  }

  /** A node's session opened or closed: its frames are stale while it is away. */
  setConnected(node: string, connected: boolean) {
    if (connected) this.offline.delete(node);
    else this.offline.add(node);
    for (const e of this.frames.values()) if (e.node === node) this.ctx.bus.publish('state', 'frame', this.public(e));
  }

  /** Drops frames of outputs no longer in the topology (or moved to another node). */
  prune() {
    for (const [o, e] of this.frames) if (!this.owns(e.node, o)) this.frames.delete(o);
  }

  get(output: string) {
    return this.frames.get(output) ?? null;
  }

  list(): Entry[] {
    return [...this.frames.values()];
  }

  /** Bytes held, for metrics and tests. */
  bytes() {
    let n = 0;
    for (const e of this.frames.values()) n += e.data.length;
    return n;
  }

  public(e: Entry): Frame {
    const out = this.ctx.topo?.outputs.get(e.output);
    return {
      output: e.output,
      node: e.node,
      wall: out?.wall ?? null,
      c: out?.c ?? null,
      r: out?.r ?? null,
      taken_at: e.taken_at,
      checked_at: e.checked_at,
      width: e.width,
      height: e.height,
      mime: e.mime,
      version: e.version,
      change: e.change,
      stale: this.offline.has(e.node) || this.now() - e.checkedMs > this.staleAfterMs
    };
  }
}

