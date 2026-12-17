import { Alert } from '@ove/facility-api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useMemo, useState } from 'react';

import { Pager, useCursorPager } from '~/components/Pager';
import { Empty, ErrorState, Loading, StreamBadge } from '~/components/States';
import { hasRole } from '~/lib/access';
import { describeError, post, seg } from '~/lib/api';
import { ALERT_RULE_LABEL, formatFull, formatTime } from '~/lib/format';
import { useEventStream } from '~/lib/hooks';
import { alertsPage, meQuery, roomsQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/alerts')({
  validateSearch: (s: Record<string, unknown>): { state?: 'open' | 'closed'; room?: string } => ({
    state: s.state === 'closed' ? 'closed' : undefined,
    room: typeof s.room === 'string' && s.room ? s.room : undefined
  }),
  head: () => ({ meta: [{ title: 'Alerts · OVE-HWM' }] }),
  component: AlertsPage
});

const SEV = { info: 'Info', warning: 'Warning', error: 'Error' } as const;

function AlertsPage() {
  const { state = 'open', room } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const qc = useQueryClient();
  const me = useQuery(meQuery);
  const rooms = useQuery(roomsQuery);
  const canAck = hasRole(me.data, ['operator']);
  const filter = { state, room };
  const pager = useCursorPager(JSON.stringify(filter));
  const q = useQuery(alertsPage({ ...filter, limit: 100 }, pager.cursor));
  const [msg, setMsg] = useState<string | null>(null);

  const handlers = useMemo(
    () => ({
      alert: (d: unknown) => {
        if (Alert.safeParse(d).success) void qc.invalidateQueries({ queryKey: ['alerts'] });
      }
    }),
    [qc]
  );
  const stream = useEventStream('/api/v1/alerts/stream', handlers, () => void qc.invalidateQueries({ queryKey: ['alerts'] }));

  const ack = useMutation({
    mutationFn: (id: string) => post(`/alerts/${seg(id)}/acknowledge`, {}, Alert),
    onSuccess: (a) => {
      setMsg(`Acknowledged: ${ALERT_RULE_LABEL[a.rule] ?? a.rule} on ${a.targets.join(', ')}.`);
      void qc.invalidateQueries({ queryKey: ['alerts'] });
    },
    onError: (e) => setMsg(`Not acknowledged. ${describeError(e)}`)
  });

  return (
    <>
      <div className="flex items-baseline gap-3">
        <h2 className="m-0">Alerts</h2>
        <StreamBadge status={stream} />
      </div>
      <div className="flex flex-wrap gap-3 items-end my-4">
        <div role="tablist" aria-label="Alert state" className="flex gap-1">
          {(['open', 'closed'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={state === s}
              className={`btn ${state === s ? 'primary' : ''}`}
              onClick={() => void navigate({ search: (x) => ({ ...x, state: s }) })}
            >
              {s === 'open' ? 'Open' : 'Closed'}
            </button>
          ))}
        </div>
        <div>
          <label className="label" htmlFor="alert-room">
            Room
          </label>
          <select id="alert-room" className="field" value={room ?? ''} onChange={(e) => void navigate({ search: (x) => ({ ...x, room: e.target.value || undefined }) })}>
            <option value="">All rooms</option>
            {rooms.data?.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div aria-live="polite" role="status">
        {msg && <p className="banner info">{msg}</p>}
      </div>
      {q.isPending ? (
        <Loading label="Loading alerts" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.items.length === 0 ? (
        <Empty>{state === 'open' ? 'No open alerts.' : 'No closed alerts.'}</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Opened</th>
                <th scope="col">Severity</th>
                <th scope="col">Rule</th>
                <th scope="col">Targets</th>
                <th scope="col">State</th>
                <th scope="col">Last event</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((a) => (
                <tr key={a.id}>
                  <td title={formatFull(a.opened_at)}>{formatTime(a.opened_at)}</td>
                  <td className={a.severity === 'error' ? 'lvl-error' : a.severity === 'warning' ? 'lvl-warning' : ''}>{SEV[a.severity]}</td>
                  <td>{ALERT_RULE_LABEL[a.rule] ?? a.rule}</td>
                  <td className="mono">{a.targets.join(', ')}</td>
                  <td>
                    {a.closed_at ? `Closed ${formatTime(a.closed_at)}` : 'Open'}
                    {a.acknowledged_by && <div className="sub">Acknowledged by {a.acknowledged_by}</div>}
                  </td>
                  <td className="text-s">
                    {a.last_event ?? '—'}
                  </td>
                  <td>
                    {canAck && !a.closed_at && !a.acknowledged_by && (
                      <button type="button" className="btn" disabled={ack.isPending && ack.variables === a.id} onClick={() => ack.mutate(a.id)}>
                        Acknowledge
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager pager={pager} nextCursor={q.data.next_cursor} />
        </>
      )}
      {!canAck && <p className="sub mt-4">Acknowledging an alert needs the Operator role.</p>}
    </>
  );
}
