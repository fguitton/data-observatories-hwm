import { useQuery } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Fragment, useState } from 'react';

import { OperationResult, StepList } from '~/components/OperationDialog';
import { Pager, useCursorPager } from '~/components/Pager';
import { Empty, ErrorState, Loading } from '~/components/States';
import { formatFull, formatTime, isoToLocalInput, localInputToIso } from '~/lib/format';
import { isTerminal, kindLabel, STATUS_LABEL, STEP_GLYPH } from '~/lib/operations';
import { operationsPage } from '~/lib/queries';

export const Route = createFileRoute('/_app/operations')({
  validateSearch: (s: Record<string, unknown>): { target?: string; since?: string } => ({
    target: typeof s.target === 'string' && s.target ? s.target : undefined,
    since: typeof s.since === 'string' && s.since ? s.since : undefined
  }),
  head: () => ({ meta: [{ title: 'Operations · OVE-HWM' }] }),
  component: OperationsPage
});

function OperationsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const pager = useCursorPager(JSON.stringify(search));
  const q = useQuery({
    ...operationsPage({ ...search, limit: 50 }, pager.cursor),
    refetchInterval: (query) => (query.state.data?.items.some((o) => !isTerminal(o.status)) ? 2_000 : 15_000)
  });
  const [open, setOpen] = useState<string | null>(null);
  const [target, setTarget] = useState(search.target ?? '');
  const [since, setSince] = useState(isoToLocalInput(search.since));

  return (
    <>
      <h2>Operations</h2>
      <p className="sub">Recent operations from every client, with their steps and checks.</p>
      <form
        role="search"
        className="flex flex-wrap gap-3 items-end my-4"
        onSubmit={(e) => {
          e.preventDefault();
          void navigate({ search: { target: target.trim() || undefined, since: localInputToIso(since) } });
        }}
      >
        <div>
          <label className="label" htmlFor="op-target">
            Target
          </label>
          <input id="op-target" className="field w-56" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="obs-node-07/DP-1" />
        </div>
        <div>
          <label className="label" htmlFor="op-since">
            Since
          </label>
          <input id="op-since" type="datetime-local" className="field" value={since} onChange={(e) => setSince(e.target.value)} />
        </div>
        <button type="submit" className="btn primary">
          Filter
        </button>
      </form>
      {q.isPending ? (
        <Loading label="Loading operations" rows={5} />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <Empty>No operations{search.target || search.since ? ' match these filters' : ' yet'}.</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Started</th>
                <th scope="col">Kind</th>
                <th scope="col">Targets</th>
                <th scope="col">By</th>
                <th scope="col">Steps</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((o) => {
                const expanded = open === o.id;
                return (
                  <Fragment key={o.id}>
                    <tr>
                      <td title={formatFull(o.created_at)}>{formatTime(o.created_at)}</td>
                      <td>{kindLabel(o.kind)}</td>
                      <td className="mono">
                        {o.targets.slice(0, 3).join(', ')}
                        {o.targets.length > 3 ? ` and ${o.targets.length - 3} more` : ''}
                      </td>
                      <td>
                        <span className="mono">{o.requested_by.person ?? '—'}</span>
                        <span className="sub"> via {o.requested_by.via}</span>
                      </td>
                      <td>
                        <span aria-label={o.steps.map((s) => `${s.name} ${s.status}`).join(', ')}>
                          {o.steps.map((s) => `${s.name.replace(/_/g, ' ')} ${STEP_GLYPH[s.status]}`).join(' · ') || '—'}
                        </span>
                      </td>
                      <td>
                        <span className={o.status === 'failed' || o.status === 'deadline_exceeded' ? 'text-err' : ''}>{STATUS_LABEL[o.status]}</span>{' '}
                        <button type="button" className="btn link" aria-expanded={expanded} aria-controls={`op-${o.id}`} onClick={() => setOpen(expanded ? null : o.id)}>
                          {expanded ? 'Hide' : 'Details'}
                        </button>
                      </td>
                    </tr>
                    {expanded && (
                      <tr id={`op-${o.id}`}>
                        <td colSpan={6} className="bg-panel">
                          <dl className="dl">
                            <dt>ID</dt>
                            <dd className="mono">{o.id}</dd>
                            <dt>Reason</dt>
                            <dd>{o.reason}</dd>
                            <dt>Targets</dt>
                            <dd className="mono">{o.targets.join(', ')}</dd>
                            <dt>Affected</dt>
                            <dd>
                              {o.affects.outputs.length} outputs, {o.affects.panels.length} panels, {o.affects.walls.length} walls
                            </dd>
                            <dt>Finished</dt>
                            <dd>{o.finished_at ? formatFull(o.finished_at) : 'Not yet'}</dd>
                            {o.error && (
                              <>
                                <dt>Error</dt>
                                <dd className="text-err">
                                  {o.error.code}: {o.error.message}
                                </dd>
                              </>
                            )}
                          </dl>
                          <StepList op={o} />
                          <OperationResult op={o} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          <Pager pager={pager} nextCursor={q.data.next_cursor} />
        </>
      )}
    </>
  );
}
