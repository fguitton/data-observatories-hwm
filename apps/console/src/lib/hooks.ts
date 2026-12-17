import { FrameWatch } from '@ove/facility-api';
import { useEffect, useRef, useState } from 'react';

import { ApiError, request } from './api';

/** Current time, ticking every `ms`, so ages re-render. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export type StreamStatus = 'off' | 'connecting' | 'open' | 'reconnecting';

/**
 * Subscribes to a server-sent event stream. The browser's EventSource resends `Last-Event-ID` when it reconnects;
 * a `reset` event means the gap was too long and the caller must re-read its snapshot.
 */
export function useEventStream(
  url: string | null,
  handlers: Record<string, (data: unknown) => void>,
  onReset?: () => void
): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>(url ? 'connecting' : 'off');
  const ref = useRef({ handlers, onReset });
  ref.current = { handlers, onReset };
  const names = Object.keys(handlers).sort().join(',');

  useEffect(() => {
    if (!url || typeof EventSource === 'undefined') {
      setStatus('off');
      return;
    }
    setStatus('connecting');
    const es = new EventSource(url, { withCredentials: true });
    es.onopen = () => setStatus('open');
    es.onerror = () => setStatus(es.readyState === EventSource.CLOSED ? 'off' : 'reconnecting');
    const listeners: [string, (e: MessageEvent) => void][] = names
      .split(',')
      .filter(Boolean)
      .map((name) => [
        name,
        (e: MessageEvent) => {
          let data: unknown;
          try {
            data = JSON.parse(e.data as string);
          } catch {
            return;
          }
          ref.current.handlers[name]?.(data);
        }
      ]);
    listeners.push(['reset', () => ref.current.onReset?.()]);
    for (const [n, l] of listeners) es.addEventListener(n, l as EventListener);
    return () => {
      for (const [n, l] of listeners) es.removeEventListener(n, l as EventListener);
      es.close();
    };
  }, [url, names]);

  return status;
}

const WATCH_TTL_S = 30;
const WATCH_RENEW_MS = 20_000;

/**
 * Holds a watch lease on one output while mounted, so its node sends full-size frames; renews it while the page is
 * open and ends it on unmount. The lease also expires by itself if the page goes away without saying so.
 * Returns 'limit' when the controller already has as many outputs watched as it allows.
 */
export function useFrameWatch(output: string | null): 'off' | 'watching' | 'limit' | 'error' {
  const [state, setState] = useState<'off' | 'watching' | 'limit' | 'error'>('off');
  useEffect(() => {
    if (!output) {
      setState('off');
      return;
    }
    let id: string | null = null;
    let gone = false;
    const start = async () => {
      try {
        const w = await request('/frames/watches', { method: 'POST', body: { outputs: [output], ttl_s: WATCH_TTL_S }, schema: FrameWatch });
        if (gone) return void request(`/frames/watches/${w.id}`, { method: 'DELETE' }).catch(() => {});
        id = w.id;
        setState('watching');
      } catch (e) {
        if (!gone) setState(e instanceof ApiError && e.status === 429 ? 'limit' : 'error');
      }
    };
    void start();
    const timer = setInterval(() => {
      if (!id) return void start(); // retry after the limit or an error
      request(`/frames/watches/${id}`, { method: 'PUT', body: { ttl_s: WATCH_TTL_S }, schema: FrameWatch }).catch(() => {
        id = null; // expired (the controller restarted, say): take a new one
        void start();
      });
    }, WATCH_RENEW_MS);
    return () => {
      gone = true;
      clearInterval(timer);
      if (id) void request(`/frames/watches/${id}`, { method: 'DELETE' }).catch(() => {});
    };
  }, [output]);
  return state;
}
