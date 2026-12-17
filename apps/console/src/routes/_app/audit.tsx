import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';

import { Pager, useCursorPager } from '~/components/Pager';
import { Empty, ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { auditCsv } from '~/lib/auditCsv';
import { download } from '~/lib/csv';
import { formatFull, formatTime, isoToLocalInput, localInputToIso, titleCase } from '~/lib/format';
import { auditPage, meQuery } from '~/lib/queries';

type Filters = { actor?: string; target?: string; from?: string; to?: string };
const KEYS = ['actor', 'target', 'from', 'to'] as const;

export const Route = createFileRoute('/_app/audit')({
  validateSearch: (s: Record<string, unknown>): Filters => {
    const out: Filters = {};
    for (const k of KEYS) if (typeof s[k] === 'string' && s[k]) out[k] = s[k] as string;
    return out;
  },
  head: () => ({ meta: [{ title: 'Audit · OVE-HWM' }] }),
  component: AuditPage
});

function AuditPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const me = useQuery(meQuery);
  const pager = useCursorPager(JSON.stringify(search));
  const allowed = !me.data || hasRole(me.data, ['engineer', 'administrator']);
  const q = useQuery({ ...auditPage({ ...search, limit: 100 }, pager.cursor), enabled: allowed });
  const [f, setF] = useState<Filters>(search);

  if (!allowed) {
    return (
      <>
        <h2>Audit</h2>
        <p className="note">The audit log needs the Engineer or Administrator role.</p>
      </>
    );
  }

  return (
    <>
      <h2>Audit</h2>
      <p className="sub">Every allowed and denied action, from every client. Kept two years.</p>
      <form
        role="search"
        aria-label="Audit filters"
        className="flex flex-wrap gap-3 items-end my-4"
        onSubmit={(e) => {
          e.preventDefault();
          const next: Filters = {};
          for (const k of KEYS) if (f[k]?.trim()) next[k] = f[k]!.trim();
          void navigate({ search: next });
        }}
      >
        <div>
          <label className="label" htmlFor="a-actor">
            Actor
          </label>
          <input id="a-actor" className="field w-44 mono" value={f.actor ?? ''} onChange={(e) => setF({ ...f, actor: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor="a-target">
            Target
          </label>
          <input id="a-target" className="field w-52 mono" value={f.target ?? ''} onChange={(e) => setF({ ...f, target: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor="a-from">
            From
          </label>
          <input id="a-from" type="datetime-local" className="field" value={isoToLocalInput(f.from)} onChange={(e) => setF({ ...f, from: localInputToIso(e.target.value) })} />
        </div>
        <div>
          <label className="label" htmlFor="a-to">
            To
          </label>
          <input id="a-to" type="datetime-local" className="field" value={isoToLocalInput(f.to)} onChange={(e) => setF({ ...f, to: localInputToIso(e.target.value) })} />
        </div>
        <button type="submit" className="btn primary">
          Filter
        </button>
        <button
          type="button"
          className="btn"
          disabled={!q.data || q.data.items.length === 0}
          onClick={() => q.data && download(`hwm-audit-page-${pager.page}-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.csv`, auditCsv(q.data.items))}
        >
          Export this page as CSV
        </button>
      </form>
      {q.isPending ? (
        <Loading label="Loading audit log" rows={6} />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <Empty>No audit records match.</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Actor</th>
                <th scope="col">Via</th>
                <th scope="col">Action</th>
                <th scope="col">Targets</th>
                <th scope="col">Reason</th>
                <th scope="col">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((a) => (
                <tr key={a.id}>
                  <td title={formatFull(a.time)}>{formatTime(a.time, new Date(), true)}</td>
                  <td className="mono">
                    {a.actor.id}
                    {a.actor.kind === 'client' && <span className="sub"> (client)</span>}
                  </td>
                  <td>
                    {a.via}
                    {a.via_client ? <span className="sub mono"> · {a.via_client}</span> : null}
                  </td>
                  <td>{a.action}</td>
                  <td className="mono">{a.targets.join(', ')}</td>
                  <td>{a.reason ?? '—'}</td>
                  <td className={a.outcome === 'denied' || a.outcome === 'failed' ? 'lvl-error' : ''}>
                    {titleCase(a.outcome)}
                    {a.operation ? <div className="sub mono">{a.operation}</div> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager pager={pager} nextCursor={q.data.next_cursor} />
        </>
      )}
    </>
  );
}
