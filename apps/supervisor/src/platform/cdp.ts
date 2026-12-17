// Chrome DevTools Protocol over --remote-debugging-pipe: fd 3 (to the browser) and fd 4 (from it), NUL-terminated JSON.
import type { Readable, Writable } from 'node:stream';

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };

export class CdpPipe {
  private id = 0;
  private pending = new Map<number, Pending>();
  private buf = '';
  private listeners: ((e: CdpEvent) => void)[] = [];
  closed = false;

  constructor(private out: Writable, input: Readable) {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const frame = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        this.dispatch(frame);
      }
    });
    input.on('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('DevTools pipe closed'));
      this.pending.clear();
    });
  }

  private dispatch(frame: string) {
    let m: { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
    try {
      m = JSON.parse(frame);
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error.message));
      else p?.resolve(m.result);
    } else if (m.method) for (const l of this.listeners) l({ method: m.method, params: m.params ?? {}, sessionId: m.sessionId });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error('DevTools pipe closed'));
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }

  on(l: (e: CdpEvent) => void) {
    this.listeners.push(l);
  }
}
