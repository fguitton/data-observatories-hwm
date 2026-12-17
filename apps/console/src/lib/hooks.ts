import { useEffect, useRef, useState } from 'react';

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
