// Device sessions. Nodes and bridges prove their key by signing a nonce. A node whose key is not enrolled waits on
// its session for an administrator to approve it (enrolment.ts).
// Nodes behind a bridge arrive as streams multiplexed on the bridge's own session; the bridge never reads them.
import { randomBytes } from 'node:crypto';
import { authPayload, ControllerMessage, decodeBinary, DeviceMessage, fingerprint, FrameHeader, frameProblem, importPublicPem, MuxFrame, unmuxBinary, verifyBytes } from '@ove/spec-schema';
import type { Hwm } from './hwm';
import { emitEvent } from './events';
import { onBridgeConnection, onBridgeObserved, onNodeAck, onNodeConnection, onNodeObserved } from './state';
import { iso } from './util';

/** A raw duplex text channel: a WebSocket, or one stream inside a bridge's WebSocket. */
export type RawChannel = { send(text: string): void; close(reason: string): void; remote: string; viaBridge: string | null };

export type DeviceSession = {
  kind: 'node' | 'bridge';
  id: string;
  bootId: string;
  viaBridge: string | null;
  connectedAt: string;
  send(m: ControllerMessage): void;
  close(reason: string): void;
};

const PING_MS = 20000;

export type Handlers = { message(text: string): void; binary(bytes: Uint8Array): void; closed(): void };

export class Sessions {
  readonly nodes = new Map<string, DeviceSession>();
  readonly bridges = new Map<string, DeviceSession>();
  constructor(private hwm: Hwm) {}

  get(id: string): DeviceSession | undefined {
    return this.nodes.get(id) ?? this.bridges.get(id);
  }

  /** The bridge that should act for a site: the one reporting itself active, else any connected one. */
  activeBridge(site: string): DeviceSession | undefined {
    const t = this.hwm.ctx.topo;
    const candidates = [...this.bridges.values()].filter((b) => t?.bridges.get(b.id)?.site === site);
    return candidates.find((b) => this.hwm.bridgeActive.get(b.id)) ?? candidates[0];
  }

  /** Attach a new channel. Returns handlers for incoming text and close. */
  attach(ch: RawChannel): Handlers {
    const ctx = this.hwm.ctx;
    const nonce = randomBytes(24).toString('base64url');
    let hello: Extract<DeviceMessage, { type: 'hello' }> | null = null;
    /** Set when a node's key is not enrolled: after it proves the key, it waits for approval. */
    let unenrolled: string | null = null;
    let waiting: { promote: () => Promise<void>; close: (reason: string) => void } | null = null;
    let session: DeviceSession | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const streams = new Map<string, Handlers>();
    const send = (m: ControllerMessage) => ch.send(JSON.stringify(m));
    const reject = async (reason: string) => {
      send({ type: 'reject', reason });
      ch.close(reason);
      await emitEvent(ctx, { source: hello?.kind === 'bridge' ? 'bridge' : 'spec', level: 'warning', node: hello?.kind === 'node' && ctx.topo?.nodes.has(hello.id) ? hello.id : null, message: `device session rejected (${reason}): id=${hello?.id ?? '?'} remote=${ch.remote}${ch.viaBridge ? ` via ${ch.viaBridge}` : ''}` });
    };
    send({ type: 'challenge', nonce, server_time: iso(ctx.clock()) });

    const handleMux = (frame: MuxFrame) => {
      if (!session || session.kind !== 'bridge') return;
      const bridgeId = session.id;
      if (frame.t === 'open') {
        const sub = this.attach({
          remote: frame.remote,
          viaBridge: bridgeId,
          send: (text) => ch.send(JSON.stringify({ t: 'data', sid: frame.sid, data: text } satisfies MuxFrame)),
          close: (reason) => {
            ch.send(JSON.stringify({ t: 'close', sid: frame.sid, reason } satisfies MuxFrame));
            streams.delete(frame.sid);
          }
        });
        streams.set(frame.sid, sub);
      } else if (frame.t === 'data') streams.get(frame.sid)?.message(frame.data);
      else {
        streams.get(frame.sid)?.closed();
        streams.delete(frame.sid);
      }
    };

    let queue: Promise<void> = Promise.resolve();
    const onMessage = async (text: string) => {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return reject('bad json');
      }
      if (raw && typeof raw === 'object' && 't' in raw) {
        const f = MuxFrame.safeParse(raw);
        if (f.success) handleMux(f.data);
        return;
      }
      const parsed = DeviceMessage.safeParse(raw);
      if (!parsed.success) {
        if (!session) return reject('bad message');
        await emitEvent(ctx, { source: session.kind === 'bridge' ? 'bridge' : 'spec', level: 'warning', node: session.kind === 'node' ? session.id : null, message: `invalid message from ${session.id}: ${parsed.error.issues[0]?.message}` });
        return;
      }
      const m = parsed.data;
      if (!session) {
        if (m.type === 'hello' && !hello) {
          hello = m;
          const t = ctx.topo;
          if (!t) return reject('controller has no desired state');
          let enrolled: string | undefined;
          let fp: string;
          try {
            fp = fingerprint(importPublicPem(m.public_key));
          } catch {
            return reject('bad key');
          }
          if (!m.schemas.includes(1)) return reject('no supported spec schema');
          if (m.kind === 'node') {
            const n = t.nodes.get(m.id);
            if (n && ch.viaBridge && t.bridges.get(ch.viaBridge)?.site !== n.site) return reject('wrong site');
            // not known, or known with another key (re-imaged or replaced): it may wait for enrolment
            if (!n || n.management !== 'supervisor' || n.fingerprint !== fp) unenrolled = fp;
          } else {
            if (ch.viaBridge) return reject('bridges connect directly');
            enrolled = t.bridges.get(m.id)?.fingerprint;
            if (!enrolled || fp !== enrolled) return reject('not enrolled');
          }
          return;
        }
        if (m.type === 'auth' && hello) {
          if (!verifyBytes(importPublicPem(hello.public_key), authPayload(hello.id, nonce), m.signature)) return reject('bad signature');
          const start = async () => {
            session = await this.register(hello!, ch);
            timer = setInterval(() => session && send({ type: 'ping', t: Date.now() }), PING_MS);
          };
          if (unenrolled) {
            if (waiting) return;
            const fp = unenrolled;
            const w = { promote: start, close: (reason: string) => ch.close(reason) };
            const r = await this.hwm.enrolments.arrived(hello, fp, ch, w);
            if (r !== 'waiting') return reject(r === 'refused' ? 'enrolment refused' : 'too many machines waiting for enrolment');
            waiting = w;
            // the session stays open: approval starts it at once
            send({ type: 'reject', reason: 'not enrolled' });
            return;
          }
          return start();
        }
        if (waiting) return;
        return reject('expected hello and auth');
      }
      await this.onDeviceMessage(session, m);
    };

    // Binary messages: a node's frame (header + image bytes), or a bridge carrying one for a node stream.
    let badFrames = 0;
    const onBinary = async (buf: Uint8Array) => {
      if (!session) return;
      if (session.kind === 'bridge') {
        const m = unmuxBinary(buf);
        if (m) streams.get(m.sid)?.binary(m.inner);
        return;
      }
      const d = decodeBinary(buf);
      const h = d && FrameHeader.safeParse(d.header);
      const problem = !d || !h ? 'unreadable binary message' : !h.success ? `bad frame header: ${h.error.issues[0]?.message}` : frameProblem(h.data, d.body.length);
      if (problem) {
        // a misbehaving node could send many: report the first few per session only
        if (++badFrames <= 3) await emitEvent(ctx, { source: 'spec', level: 'warning', node: session.id, message: `frame from ${session.id} refused: ${problem}` });
        return;
      }
      this.hwm.frames.put(session.id, h!.data!, d!.body);
    };

    return {
      binary: (bytes) => {
        queue = queue.then(() => onBinary(bytes)).catch((e) => console.error('[sessions]', e));
      },
      // One message at a time per connection: handling awaits the store, and a later message
      // (the first one after auth, say) must not overtake an earlier one.
      message: (text) => {
        queue = queue.then(() => onMessage(text)).catch((e) => console.error('[sessions]', e));
      },
      closed: () => {
        if (timer) clearInterval(timer);
        if (waiting && unenrolled) this.hwm.enrolments.left(unenrolled, waiting);
        for (const s of streams.values()) s.closed();
        streams.clear();
        if (session) this.unregister(session).catch((e) => console.error('[sessions]', e));
      }
    };
  }

  private async register(hello: Extract<DeviceMessage, { type: 'hello' }>, ch: RawChannel): Promise<DeviceSession> {
    const ctx = this.hwm.ctx;
    const map = hello.kind === 'node' ? this.nodes : this.bridges;
    const prev = map.get(hello.id);
    const session: DeviceSession = {
      kind: hello.kind,
      id: hello.id,
      bootId: hello.boot_id,
      viaBridge: ch.viaBridge,
      connectedAt: iso(ctx.clock()),
      send: (m) => ch.send(JSON.stringify(m)),
      close: (r) => ch.close(r)
    };
    map.set(hello.id, session);
    if (prev) prev.close('replaced by a newer session');
    await ctx.store.collection<{ _id: string; kind: string; public_key: string; fingerprint: string; last_seen: string; boot_id: string; version: string }>('devices').put({
      _id: hello.id,
      kind: hello.kind,
      public_key: hello.public_key,
      fingerprint: fingerprint(importPublicPem(hello.public_key)),
      last_seen: iso(ctx.clock()),
      boot_id: hello.boot_id,
      version: hello.version
    });
    session.send({ type: 'welcome', server_time: iso(ctx.clock()), generation: null });
    if (hello.kind === 'node') {
      await onNodeConnection(ctx, hello.id, true);
      this.hwm.frames.setConnected(hello.id, true);
      const spec = await this.hwm.nodeSpec(hello.id);
      if (spec) session.send({ type: 'node_spec', spec });
    } else {
      await onBridgeConnection(ctx, hello.id, true);
      const spec = await this.hwm.bridgeSpec(hello.id);
      if (spec) session.send({ type: 'bridge_spec', spec });
    }
    this.hwm.ops.deviceConnected(session);
    return session;
  }

  private async unregister(s: DeviceSession) {
    const map = s.kind === 'node' ? this.nodes : this.bridges;
    if (map.get(s.id) !== s) return; // replaced
    map.delete(s.id);
    if (s.kind === 'node') {
      this.hwm.frames.setConnected(s.id, false);
      await onNodeConnection(this.hwm.ctx, s.id, false);
    }
    else {
      this.hwm.bridgeActive.delete(s.id);
      await onBridgeConnection(this.hwm.ctx, s.id, false);
    }
  }

  private async onDeviceMessage(s: DeviceSession, m: DeviceMessage) {
    const ctx = this.hwm.ctx;
    switch (m.type) {
      case 'ack':
        if (s.kind === 'node') await onNodeAck(ctx, s.id, m.generation, m.fields);
        else await emitEvent(ctx, { source: 'spec', level: m.fields.some((f) => f.status === 'failed') ? 'error' : 'info', site: ctx.topo?.bridges.get(s.id)?.site, message: `bridge ${s.id} spec ${m.generation} ${m.fields.some((f) => f.status === 'failed') ? 'failed' : 'applied'}`, spec_generation: m.generation });
        break;
      case 'observed_node':
        if (s.kind === 'node') await onNodeObserved(ctx, s.id, m.observed);
        break;
      case 'observed_bridge':
        if (s.kind === 'bridge') {
          this.hwm.bridgeActive.set(s.id, m.observed.active);
          await onBridgeObserved(ctx, s.id, m.observed);
        }
        break;
      case 'op_update':
        this.hwm.ops.onDeviceUpdate(s, m);
        break;
      case 'event': {
        // A device may only speak for itself, or (a bridge) for its site's panels and legacy nodes.
        const t = ctx.topo;
        const site = s.kind === 'bridge' ? t?.bridges.get(s.id)?.site : t?.nodes.get(s.id)?.site;
        const node = s.kind === 'node' ? s.id : m.node && t?.nodes.get(m.node)?.site === site ? m.node : null;
        const output = m.output && t?.outputs.get(m.output)?.node === (node ?? '') ? m.output : null;
        const panel = s.kind === 'bridge' && m.panel && t?.panels.get(m.panel)?.site === site ? m.panel : null;
        const source = ['crash', 'load', 'kernel', 'gpu', 'display', 'panel', 'bridge', 'operation'].includes(m.source) ? m.source : s.kind === 'bridge' ? 'bridge' : 'kernel';
        await emitEvent(ctx, { source: source as 'bridge', level: m.level, message: m.message, node, output, panel, site, time: m.time, producer: s.id });
        break;
      }
      case 'frame_unchanged':
        if (s.kind === 'node') this.hwm.frames.confirm(s.id, m.output, m.checked_at);
        break;
      case 'pong':
      case 'hello':
      case 'auth':
        break;
    }
  }
}
