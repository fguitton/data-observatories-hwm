// Live frames (docs/live-frames.md): the latest picture of each output, kept in memory only. Nodes push a preview
// when their output changed enough and confirm now and then that it has not. While someone holds a watch lease on an
// output, its node also pushes full-size frames; the full image is dropped soon after the last lease ends.
// Nothing here touches the store or the disk.
import type { Frame, FrameWatch } from '@ove/facility-api';
import type { ControllerMessage, FrameHeader } from '@ove/spec-schema';
import type { Ctx } from './context';
import { iso, newId } from './util';

type Variant = { taken_at: string; width: number; height: number; mime: Frame['mime']; data: Uint8Array; version: number; receivedMs: number };
type Entry = Variant & { output: string; node: string; checked_at: string; checkedMs: number; change: number; full: Variant | null };
type Lease = { id: string; holder: string; outputs: string[]; createdMs: number; expiresMs: number };

export type FrameOptions = {
  /** A frame with no confirmation for this long is stale (default 90 s: three missed confirmations). */
  staleAfterMs?: number;
  /**
   * At most this many frames of one size for one output per second (default 5); more are dropped. A guard against a
   * misbehaving node, well above any node's pace: a frame dropped here is one the node believes was delivered.
   */
  maxPerSecond?: number;
  /** At most this many outputs are watched at once (default 16). */
  watchMax?: number;
  /** A full image is kept this long after the last lease on its output ends (default 10 s). */
  fullGraceMs?: number;
  /** How a message reaches a node's session, if it is connected. */
  sendToNode?: (node: string, m: ControllerMessage) => void;
};

export class WatchLimitError extends Error {
  constructor(readonly limit: number, readonly watched: number) {
    super(`at most ${limit} outputs can be watched at once; ${watched} would be`);
  }
}

export class FrameStore {
  private frames = new Map<string, Entry>();
  private offline = new Set<string>();
  private leases = new Map<string, Lease>();
  /** When each output's last lease ended, to keep its full image a little longer. */
  private unwatchedAt = new Map<string, number>();
  /** Starts at the clock, not 0: a restarted controller must not reuse a version, or a cached image passes for current. */
  private version: number;
  private staleAfterMs: number;
  private maxPerSecond: number;
  private recent = new Map<string, number[]>();
  /** Public so tests can shorten them. */
  fullGraceMs: number;
  watchMax: number;
  sendToNode: (node: string, m: ControllerMessage) => void;

  constructor(private ctx: Ctx, o: FrameOptions = {}) {
    this.version = ctx.clock().getTime();
    this.staleAfterMs = o.staleAfterMs ?? 90_000;
    this.maxPerSecond = o.maxPerSecond ?? 5;
    this.watchMax = o.watchMax ?? 16;
    this.fullGraceMs = o.fullGraceMs ?? 10_000;
    this.sendToNode = o.sendToNode ?? (() => {});
  }

  private now() {
    return this.ctx.clock().getTime();
  }

  /** A node may only send frames for its own outputs, as they are in the current topology. */
  private owns(node: string, output: string) {
    return this.ctx.topo?.outputs.get(output)?.node === node;
  }

  /** Counts a frame against its output's allowance; false when over it. */
  private allow(key: string, now: number) {
    const times = (this.recent.get(key) ?? []).filter((t) => now - t < 1000);
    if (times.length >= this.maxPerSecond) return false;
    times.push(now);
    this.recent.set(key, times);
    return true;
  }

  put(node: string, h: FrameHeader, data: Uint8Array): boolean {
    if (!this.owns(node, h.output)) return false;
    const now = this.now();
    if (!this.allow(`${h.output}#${h.size}`, now)) return false;
    const prev = this.frames.get(h.output);
    const v: Variant = { taken_at: h.taken_at, width: h.width, height: h.height, mime: h.mime, data: new Uint8Array(data), version: 0, receivedMs: now };
    if (h.size === 'full') {
      // only while watched (or just after): a full image nobody asked for is not kept
      if (!prev || !this.fullWanted(h.output, now)) return false;
      v.version = ++this.version;
      prev.full = v;
      this.ctx.bus.publish('state', 'frame', this.public(prev));
      return true;
    }
    v.version = ++this.version;
    const e: Entry = { ...v, output: h.output, node, checked_at: h.taken_at, checkedMs: now, change: h.change, full: prev?.full ?? null };
    this.frames.set(h.output, e);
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

  /** A node's session opened or closed: its frames are stale while it is away; a new session learns its watches. */
  setConnected(node: string, connected: boolean) {
    if (connected) this.offline.delete(node);
    else this.offline.add(node);
    for (const e of this.frames.values()) if (e.node === node) this.ctx.bus.publish('state', 'frame', this.public(e));
    if (connected) this.sendToNode(node, this.watchMessage(node));
  }

  /** Drops frames and watched outputs no longer in the topology (or moved to another node). */
  prune() {
    for (const [o, e] of this.frames) if (!this.owns(e.node, o)) this.frames.delete(o);
    for (const l of this.leases.values()) l.outputs = l.outputs.filter((o) => this.ctx.topo?.outputs.has(o));
  }

  get(output: string) {
    const e = this.frames.get(output) ?? null;
    if (e) this.dropUnwantedFull(e);
    return e;
  }

  list(): Entry[] {
    return [...this.frames.values()].map((e) => (this.dropUnwantedFull(e), e));
  }

  /** Bytes held, previews and full images, for metrics and tests. */
  bytes() {
    let n = 0;
    for (const e of this.list()) n += e.data.length + (e.full?.data.length ?? 0);
    return n;
  }

  public(e: Entry): Frame {
    const out = this.ctx.topo?.outputs.get(e.output);
    const until = this.watchedUntil(e.output);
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
      stale: this.offline.has(e.node) || this.now() - e.checkedMs > this.staleAfterMs,
      full: e.full ? { taken_at: e.full.taken_at, width: e.full.width, height: e.full.height, mime: e.full.mime, version: e.full.version } : null,
      watched_until: until ? iso(new Date(until)) : null
    };
  }

  // ── watch leases ──

  /** Ends expired leases; remembers when each of their outputs stopped being watched. */
  private sweep() {
    const now = this.now();
    const expired = [...this.leases.values()].filter((l) => l.expiresMs <= now);
    for (const l of expired) this.leases.delete(l.id);
    const still = this.watchedSet();
    for (const l of expired) for (const o of l.outputs) if (!still.has(o)) this.unwatchedAt.set(o, Math.max(this.unwatchedAt.get(o) ?? 0, l.expiresMs));
  }

  private watchedSet(): Set<string> {
    const now = this.now();
    const s = new Set<string>();
    for (const l of this.leases.values()) if (l.expiresMs > now) for (const o of l.outputs) s.add(o);
    return s;
  }

  /** Until when an output is watched (ms), or 0. */
  watchedUntil(output: string): number {
    const now = this.now();
    let until = 0;
    for (const l of this.leases.values()) if (l.expiresMs > now && l.expiresMs > until && l.outputs.includes(output)) until = l.expiresMs;
    return until;
  }

  private fullWanted(output: string, now: number) {
    if (this.watchedUntil(output) > now) return true;
    this.sweep();
    const ended = this.unwatchedAt.get(output);
    return ended !== undefined && now - ended < this.fullGraceMs;
  }

  private dropUnwantedFull(e: Entry) {
    if (e.full && !this.fullWanted(e.output, this.now())) e.full = null;
  }

  private watchMessage(node: string): Extract<ControllerMessage, { type: 'frame_watch' }> {
    const now = this.now();
    const outputs: { output: string; for_ms: number }[] = [];
    for (const o of this.watchedSet()) if (this.ctx.topo?.outputs.get(o)?.node === node) outputs.push({ output: o, for_ms: Math.min(300_000, this.watchedUntil(o) - now) });
    return { type: 'frame_watch', outputs: outputs.sort((a, b) => a.output.localeCompare(b.output)) };
  }

  private notify(outputs: Iterable<string>) {
    const nodes = new Set<string>();
    for (const o of outputs) {
      const n = this.ctx.topo?.outputs.get(o)?.node;
      if (n && this.ctx.topo?.nodes.get(n)?.management === 'supervisor') nodes.add(n);
    }
    for (const n of nodes) if (!this.offline.has(n)) this.sendToNode(n, this.watchMessage(n));
  }

  private lease(l: Lease): FrameWatch {
    return { id: l.id, outputs: l.outputs, created_at: iso(new Date(l.createdMs)), expires_at: iso(new Date(l.expiresMs)) };
  }

  /** A new lease; refused when it would take the number of watched outputs past the limit. */
  watch(holder: string, outputs: string[], ttlMs: number): FrameWatch {
    this.sweep();
    const all = this.watchedSet();
    for (const o of outputs) all.add(o);
    if (all.size > this.watchMax) throw new WatchLimitError(this.watchMax, all.size);
    const now = this.now();
    const l: Lease = { id: newId('fw'), holder, outputs: [...new Set(outputs)].sort(), createdMs: now, expiresMs: now + ttlMs };
    this.leases.set(l.id, l);
    this.notify(l.outputs);
    return this.lease(l);
  }

  /** Pushes a lease's end further; null when it is unknown, expired or someone else's. */
  renew(id: string, holder: string, ttlMs: number): FrameWatch | null {
    this.sweep();
    const l = this.leases.get(id);
    if (!l || l.holder !== holder) return null;
    l.expiresMs = this.now() + ttlMs;
    this.notify(l.outputs);
    return this.lease(l);
  }

  end(id: string, holder: string): boolean {
    this.sweep();
    const l = this.leases.get(id);
    if (!l || l.holder !== holder) return false;
    this.leases.delete(id);
    this.sweep();
    const still = this.watchedSet();
    for (const o of l.outputs) if (!still.has(o)) this.unwatchedAt.set(o, this.now());
    this.notify(l.outputs);
    return true;
  }
}
