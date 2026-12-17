import { Event, EventQuery, EventSource, Level } from '@ove/facility-api';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import type { z } from 'zod';

import { Pager, useCursorPager } from '~/components/Pager';
import { Empty, ErrorState, Loading, StreamBadge } from '~/components/States';
import { hasRole } from '~/lib/access';
import { buildUrl, isApiError } from '~/lib/api';
import { formatFull, formatTime, isoToLocalInput, localInputToIso } from '~/lib/format';
import { useEventStream } from '~/lib/hooks';
import { eventsPage, meQuery } from '~/lib/queries';

type EventT = z.infer<typeof Event>;
const FILTER_KEYS = ['site', 'room', 'wall', 'positions', 'node', 'output', 'panel', 'from', 'to', 'sources', 'min_level', 'annotation', 'text'] as const;
type Filters = Partial<Record<(typeof FILTER_KEYS)[number], string>>;

export const Route = createFileRoute('/_app/events')({
  validateSearch: (s: Record<string, unknown>): Filters => {
    const out: Filters = {};
    for (const k of FILTER_KEYS) if (typeof s[k] === 'string' && s[k]) out[k] = s[k] as string;
    return out;
  },
  head: () => ({ meta: [{ title: 'Events · OVE-HWM' }] }),
  component: EventsPage
});

const SOURCES = EventSource.options;
const LEVELS = Level.options;
const RESTRICTED = new Set(['console', 'exception']);
const LIVE_MAX = 500;

function EventsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const me = useQuery(meQuery);
  const engineer = hasRole(me.data, ['engineer']);
  const [live, setLive] = useState(false);

  const filters = useMemo(() => ({ ...search }) as Filters, [search]);
  const filterKey = JSON.stringify(filters);
  const pager = useCursorPager(filterKey);
  const q = useQuery({ ...eventsPage({ ...filters, limit: 100 }, pager.cursor), enabled: !live });

  return (
    <>
      <h2>Events</h2>
      <FilterForm key={filterKey} initial={filters} engineer={engineer} onSearch={(f) => void navigate({ search: f })} />
      <div className="flex items-center gap-3 my-3">
        <label className="flex items-center gap-2 text-s">
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Live tail
        </label>
        <span className="sub">{live ? 'New events appear at the top as they arrive.' : 'Search results, newest first.'}</span>
      </div>
      {live ? (
        <LiveTail filters={filters} />
      ) : q.isPending ? (
        <Loading label="Searching events" rows={5} />
      ) : q.error ? (
        <ForbiddenOr error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <Empty>No events match these filters.</Empty>
      ) : (
        <>
          <EventTable items={q.data.items} />
          <Pager pager={pager} nextCursor={q.data.next_cursor} />
        </>
      )}
      <p className="sub mt-4">
        {engineer
          ? 'Console and exception lines are visible because you hold Engineer.'
          : 'Console and exception lines from pages are shown only to people with the Engineer role.'}
      </p>
    </>
  );
}

function ForbiddenOr({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  if (isApiError(error) && error.code === 'forbidden') {
    return (
      <div className="note" role="alert">
        The controller refused this search: {error.message || 'no grant covers it'}. Console and exception sources need the Engineer role; remove them from Sources or narrow the
        place filters to rooms you hold a grant for.
      </div>
    );
  }
  return <ErrorState error={error} onRetry={onRetry} />;
}

function EventTable({ items }: { items: EventT[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="tbl">
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col">Position</th>
            <th scope="col">Source</th>
            <th scope="col">Level</th>
            <th scope="col">Message</th>
            <th scope="col">Target</th>
          </tr>
        </thead>
        <tbody>
          {items.map((e) => (
            <tr key={e.id}>
              <td className="mono whitespace-nowrap" title={formatFull(e.time)}>
                {formatTime(e.time, new Date(), true)}
                {e.clock_flagged && <span title="The producer's clock was off; time may be inaccurate"> ⚠︎</span>}
              </td>
              <td>{e.c != null && e.r != null ? `${e.c},${e.r}` : '—'}</td>
              <td>{e.source}</td>
              <td className={`lvl-${e.level}`}>{e.level}</td>
              <td className="break-words max-w-[48ch]">
                {e.message}
                {Object.keys(e.annotations).length > 0 && (
                  <div className="sub">
                    {Object.entries(e.annotations)
                      .map(([k, f]) => `${k}: ${Object.entries(f).map(([a, b]) => `${a} ${b}`).join(', ')}`)
                      .join(' · ')}
                  </div>
                )}
              </td>
              <td className="mono">{e.output ?? e.node ?? e.panel ?? e.wall ?? e.room ?? e.site}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LiveTail({ filters }: { filters: Filters }) {
  const [items, setItems] = useState<EventT[]>([]);
  const [reset, setReset] = useState(false);
  const { from: _from, to: _to, ...rest } = filters;
  const url = buildUrl('/events/stream', rest);
  const handlers = useMemo(
    () => ({
      event: (d: unknown) => {
        const p = Event.safeParse(d);
        if (p.success) setItems((xs) => [p.data, ...xs.filter((x) => x.id !== p.data.id)].slice(0, LIVE_MAX));
      }
    }),
    []
  );
  const status = useEventStream(url, handlers, () => setReset(true));
  return (
    <>
      <div className="flex items-center gap-3 mb-2">
        <StreamBadge status={status} />
        <span className="sub">
          {items.length} event{items.length === 1 ? '' : 's'} received (keeps the last {LIVE_MAX})
        </span>
        {items.length > 0 && (
          <button type="button" className="btn" onClick={() => setItems([])}>
            Clear
          </button>
        )}
      </div>
      {reset && <p className="banner warn">The stream skipped events while disconnected. Turn off live tail to search the gap.</p>}
      {items.length === 0 ? <p className="sub">Waiting for events…</p> : <EventTable items={items} />}
    </>
  );
}

function FilterForm({ initial, engineer, onSearch }: { initial: Filters; engineer: boolean; onSearch: (f: Filters) => void }) {
  const [f, setF] = useState<Filters>(initial);
  const [sources, setSources] = useState<Set<string>>(new Set((initial.sources ?? '').split(',').filter(Boolean)));
  const set = (k: keyof Filters) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value || undefined }));
  const candidate: Filters = { ...f, sources: sources.size ? [...sources].join(',') : undefined };
  const parsed = EventQuery.safeParse(Object.fromEntries(Object.entries(candidate).filter(([, v]) => v)));
  const problems = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  const text = (k: keyof Filters, label: string, placeholder?: string, w = 'w-36') => (
    <div>
      <label className="label" htmlFor={`f-${k}`}>
        {label}
      </label>
      <input id={`f-${k}`} className={`field ${w}`} value={f[k] ?? ''} onChange={set(k)} placeholder={placeholder} />
    </div>
  );
  return (
    <form
      role="search"
      aria-label="Event filters"
      className="card !p-4 my-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (parsed.success) onSearch(Object.fromEntries(Object.entries(candidate).filter(([, v]) => v)) as Filters);
      }}
    >
      <div className="flex flex-wrap gap-3 items-end">
        {text('site', 'Site')}
        {text('room', 'Room')}
        {text('wall', 'Wall')}
        {text('positions', 'Positions', '4:2,5:2', 'w-28')}
        {text('node', 'Node')}
        {text('output', 'Output')}
        {text('panel', 'Panel')}
        <div>
          <label className="label" htmlFor="f-from">
            From
          </label>
          <input id="f-from" type="datetime-local" className="field" value={isoToLocalInput(f.from)} onChange={(e) => setF((x) => ({ ...x, from: localInputToIso(e.target.value) }))} />
        </div>
        <div>
          <label className="label" htmlFor="f-to">
            To
          </label>
          <input id="f-to" type="datetime-local" className="field" value={isoToLocalInput(f.to)} onChange={(e) => setF((x) => ({ ...x, to: localInputToIso(e.target.value) }))} />
        </div>
        <div>
          <label className="label" htmlFor="f-level">
            Minimum level
          </label>
          <select id="f-level" className="field" value={f.min_level ?? ''} onChange={set('min_level')}>
            <option value="">Any</option>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l} and above
              </option>
            ))}
          </select>
        </div>
        {text('annotation', 'Annotation', 'vizzy-context.launchId:…', 'w-56')}
        {text('text', 'Text', undefined, 'w-48')}
      </div>
      <fieldset className="mt-3 border-0 p-0 m-0">
        <legend className="label">Sources (none ticked means all you may see)</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {SOURCES.map((s) => (
            <label key={s} className="flex items-center gap-1.5 text-s">
              <input
                type="checkbox"
                checked={sources.has(s)}
                onChange={(e) =>
                  setSources((cur) => {
                    const n = new Set(cur);
                    if (e.target.checked) n.add(s);
                    else n.delete(s);
                    return n;
                  })
                }
              />
              {s}
              {RESTRICTED.has(s) && !engineer && <span className="sub">(Engineer)</span>}
            </label>
          ))}
        </div>
      </fieldset>
      {problems.length > 0 && (
        <ul className="sub text-err mt-2" role="alert">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      <div className="flex gap-2 mt-3">
        <button type="submit" className="btn primary" disabled={!parsed.success}>
          Search
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setF({});
            setSources(new Set());
            onSearch({});
          }}
        >
          Clear filters
        </button>
      </div>
    </form>
  );
}
