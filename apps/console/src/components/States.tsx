import type { ReactNode } from 'react';

import { describeError, fieldErrors, isApiError } from '~/lib/api';
import { ageSeconds, formatAge, formatFull, isStale, STALE_AFTER_S } from '~/lib/format';
import { useNow } from '~/lib/hooks';

export function Loading({ label = 'Loading', rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div role="status" aria-live="polite" className="my-4">
      <span className="sr-only">{label}…</span>
      <div aria-hidden="true" className="flex flex-col gap-2">
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="skeleton h-6" style={{ width: `${90 - i * 12}%` }} />
        ))}
      </div>
    </div>
  );
}

export function ErrorState({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  const fields = fieldErrors(error);
  return (
    <div role="alert" className="banner err">
      <strong>{title ?? 'Could not load this.'}</strong> {describeError(error)}
      {fields.length > 0 && (
        <ul className="mt-1 ml-4 list-disc">
          {fields.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      {onRetry && !(isApiError(error) && error.code === 'forbidden') && (
        <div className="mt-2">
          <button type="button" className="btn" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="banner info">{children}</p>;
}

/** "Observed 42 s ago", highlighted when older than the stale threshold. */
export function Age({ at, prefix = '', threshold = STALE_AFTER_S }: { at: string | null | undefined; prefix?: string; threshold?: number }) {
  const now = useNow();
  if (!at) return <span className="sub">{prefix}never</span>;
  const stale = isStale(at, now, threshold);
  const text = `${prefix}${formatAge(ageSeconds(at, now))}`;
  return (
    <time dateTime={at} title={formatFull(at)} className={stale ? 'text-warn' : undefined}>
      {stale ? `Stale: ${text}` : text}
    </time>
  );
}

/** Banner when the data on screen is older than the threshold, e.g. the stream is down and polling failed. */
export function StaleBanner({ at, what = 'This data', threshold = STALE_AFTER_S }: { at: string | null | undefined; what?: string; threshold?: number }) {
  const now = useNow();
  if (!at || !isStale(at, now, threshold)) return null;
  return (
    <div className="banner warn" role="status">
      {what} is stale: last observed {formatAge(ageSeconds(at, now))} ({formatFull(at)}).
    </div>
  );
}

/** Wraps the four states of a query. */
export function QueryState<T>({
  q,
  children,
  empty,
  isEmpty,
  label
}: {
  q: { data: T | undefined; error: unknown; isPending: boolean; refetch: () => unknown };
  children: (data: T) => ReactNode;
  empty?: ReactNode;
  isEmpty?: (d: T) => boolean;
  label?: string;
}) {
  if (q.isPending) return <Loading label={label} />;
  if (q.error && q.data === undefined) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (q.data === undefined) return <Loading label={label} />;
  if (empty && (isEmpty ? isEmpty(q.data) : Array.isArray(q.data) && q.data.length === 0)) return <Empty>{empty}</Empty>;
  return (
    <>
      {q.error ? <ErrorState error={q.error} title="Could not refresh; showing the last data." onRetry={() => q.refetch()} /> : null}
      {children(q.data)}
    </>
  );
}

export function StreamBadge({ status }: { status: 'off' | 'connecting' | 'open' | 'reconnecting' }) {
  const text = { off: 'Live updates off', connecting: 'Connecting…', open: 'Live', reconnecting: 'Reconnecting…' }[status];
  const tone = status === 'open' ? 'ok' : status === 'reconnecting' ? 'warn' : '';
  return (
    <span className={`pill ${tone}`} role="status">
      <span aria-hidden="true">{status === 'open' ? '●' : '○'}</span> {text}
    </span>
  );
}
