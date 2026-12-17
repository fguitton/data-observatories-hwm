// The device side of a session: connect, prove the key, reconnect with back-off and jitter.
import type { KeyObject } from 'node:crypto';
import type { MachineFacts } from '@ove/facility-api';
import { authPayload, ControllerMessage, type DeviceMessage } from './protocol';
import { exportPublicPem, publicFromPrivate, signBytes } from './signing';

export type DeviceClientOptions = {
  url: string;
  kind: 'node' | 'bridge';
  id: string;
  privateKey: KeyObject;
  bootId: string;
  version: string;
  cachedGeneration: () => number | null;
  /** Sent with hello so a machine that is not enrolled can be recognised and approved. */
  facts?: () => MachineFacts | null;
  onMessage: (m: ControllerMessage) => void;
  onConnected?: (connected: boolean) => void;
  /** Non-protocol frames on the same socket (the bridge's multiplexed node streams). */
  onFrame?: (raw: Record<string, unknown>) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
};

export class DeviceClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff: number;
  private authed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  lastReject: string | null = null;

  constructor(private o: DeviceClientOptions) {
    this.backoff = o.minBackoffMs ?? 1000;
  }

  get connected() {
    return this.authed && this.ws?.readyState === WebSocket.OPEN;
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
    this.ws = null;
  }

  /** Drop the connection and reconnect (used after a simulated reboot). */
  reconnect() {
    this.ws?.close();
  }

  send(m: DeviceMessage): boolean {
    return this.sendRaw(JSON.stringify(m));
  }
  /** A binary message: a frame (encodeBinary), or a node's frame wrapped by the bridge (muxBinary). */
  sendBytes(bytes: Uint8Array): boolean {
    if (!this.connected) return false;
    this.ws!.send(bytes as Uint8Array<ArrayBuffer>);
    return true;
  }
  sendRaw(text: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(text);
    return true;
  }
  setBootId(id: string) {
    this.o.bootId = id;
  }

  private connect() {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch {
      return this.schedule();
    }
    this.ws = ws;
    this.authed = false;
    ws.onmessage = (ev) => {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if ('t' in raw) return this.o.onFrame?.(raw);
      const parsed = ControllerMessage.safeParse(raw);
      if (!parsed.success) return;
      const m = parsed.data;
      if (m.type === 'challenge') {
        this.send({ type: 'hello', kind: this.o.kind, id: this.o.id, public_key: exportPublicPem(publicFromPrivate(this.o.privateKey)), boot_id: this.o.bootId, version: this.o.version, schemas: [1], cached_generation: this.o.cachedGeneration(), ...(this.o.facts?.() ? { facts: this.o.facts()! } : {}) });
        this.send({ type: 'auth', signature: signBytes(this.o.privateKey, authPayload(this.o.id, m.nonce)) });
        return;
      }
      if (m.type === 'welcome') {
        this.authed = true;
        this.lastReject = null;
        this.backoff = this.o.minBackoffMs ?? 1000;
        this.o.onConnected?.(true);
      }
      if (m.type === 'reject') this.lastReject = m.reason;
      if (m.type === 'ping') this.send({ type: 'pong', t: m.t });
      this.o.onMessage(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      const was = this.authed;
      this.authed = false;
      this.ws = null;
      if (was) this.o.onConnected?.(false);
      this.schedule();
    };
    ws.onerror = () => {};
  }

  private schedule() {
    if (this.stopped) return;
    const max = this.o.maxBackoffMs ?? 30000;
    const delay = Math.min(max, this.backoff) * (0.5 + Math.random() / 2);
    this.backoff = Math.min(max, this.backoff * 2);
    this.timer = setTimeout(() => this.connect(), delay);
  }
}
