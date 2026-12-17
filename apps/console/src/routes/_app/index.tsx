import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';

import { Age, Empty, ErrorState, Loading, StaleBanner } from '~/components/States';
import { formatTime, oldest, titleCase } from '~/lib/format';
import { roomsQuery, sitesQuery, stateQuery, wallsQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/')({
  head: () => ({ meta: [{ title: 'Sites and rooms · OVE-HWM' }] }),
  component: SitesPage
});

const SEV_TEXT = { info: 'Info', warning: 'Warning', error: 'Error' } as const;

function SitesPage() {
  const sites = useQuery(sitesQuery);
  const rooms = useQuery(roomsQuery);
  const walls = useQuery(wallsQuery);
  const state = useQuery({ ...stateQuery({}), refetchInterval: 15_000 });

  const loading = sites.isPending || rooms.isPending || walls.isPending;
  const error = sites.error ?? rooms.error ?? walls.error;

  return (
    <>
      <h2>Sites and rooms</h2>
      <p className="sub">Each site with its bridges and link state; each room and wall with outputs loaded and what needs attention.</p>
      {state.data && <StaleBanner at={oldest(state.data.walls.map((w) => w.observed_at))} what="Wall state" />}
      {state.error && <ErrorState error={state.error} title="Live state is unavailable; topology only." onRetry={() => state.refetch()} />}
      {loading ? (
        <Loading label="Loading sites" rows={4} />
      ) : error ? (
        <ErrorState
          error={error}
          onRetry={() => {
            void sites.refetch();
            void rooms.refetch();
            void walls.refetch();
          }}
        />
      ) : sites.data?.length === 0 ? (
        <Empty>No sites are configured. An administrator adds them under Configuration.</Empty>
      ) : (
        sites.data?.map((site) => {
          const siteRooms = (rooms.data ?? []).filter((r) => r.site === site.id);
          return (
            <section key={site.id} aria-labelledby={`site-${site.id}`} className="mb-8">
              <h3 id={`site-${site.id}`} className="!text-l !mt-6">
                {site.name}
              </h3>
              <ul className="list-none p-0 m-0 mb-4 flex flex-wrap gap-x-6 gap-y-1 sub">
                {site.bridges.length === 0 && <li>No bridge</li>}
                {site.bridges.map((b) => {
                  const bs = state.data?.bridges.find((x) => x.bridge === b);
                  return (
                    <li key={b}>
                      <span className="mono">{b}</span>:{' '}
                      {!bs ? (
                        'no state'
                      ) : bs.connected ? (
                        <>
                          <span className="text-ok">connected</span> · link to controller {bs.wan_ok ? 'OK' : <span className="text-err">down</span>}
                        </>
                      ) : (
                        <span className="text-err">✕ offline since {formatTime(bs.observed_at)}</span>
                      )}
                      {bs && (
                        <>
                          {' '}
                          · <Age at={bs.observed_at} />
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
              {siteRooms.length === 0 ? (
                <Empty>No rooms at this site.</Empty>
              ) : (
                <div className="grid gap-5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))' }}>
                  {siteRooms.map((room) => {
                    const roomWalls = (walls.data ?? []).filter((w) => w.room === room.id);
                    return (
                      <article key={room.id} className="card" aria-labelledby={`room-${room.id}`}>
                        <h4 id={`room-${room.id}`} className="m-0 text-m font-semibold">
                          {room.name}
                        </h4>
                        <p className="sub m-0">
                          {roomWalls.length} wall{roomWalls.length === 1 ? '' : 's'} · {room.panels.length} panel{room.panels.length === 1 ? '' : 's'} without a wall position
                        </p>
                        {roomWalls.length === 0 && <p className="sub">No walls.</p>}
                        {roomWalls.map((w) => {
                          const sum = state.data?.walls.find((s) => s.wall === w.id);
                          const nodeIds = new Set(w.positions.map((p) => p.node).filter(Boolean) as string[]);
                          const legacy = (state.data?.nodes ?? []).filter((n) => nodeIds.has(n.node) && n.legacy).length;
                          const allOk = sum && sum.outputs_ok === sum.outputs_total && sum.attention.length === 0;
                          return (
                            <div key={w.id} className="mt-3 border-t border-line pt-3">
                              <Link to="/walls/$wallId" params={{ wallId: w.id }} className="font-semibold">
                                {w.name}
                              </Link>
                              <p className="sub m-0">
                                {w.cols} × {w.rows} · {nodeIds.size} node{nodeIds.size === 1 ? '' : 's'} · {w.positions.filter((p) => p.output).length} outputs
                              </p>
                              {sum ? (
                                <p className="m-0 text-s">
                                  <span aria-hidden="true">{allOk ? '● ' : '▲ '}</span>
                                  {sum.outputs_ok} of {sum.outputs_total} outputs loaded
                                  {sum.attention.length > 0 && ` · ${sum.attention.length} need${sum.attention.length === 1 ? 's' : ''} attention`}
                                  <span className="sub">
                                    {' '}
                                    · <Age at={sum.observed_at} />
                                  </span>
                                </p>
                              ) : (
                                <p className="sub m-0">{state.isPending ? 'Loading state…' : 'No state reported.'}</p>
                              )}
                              {sum && sum.attention.length > 0 && (
                                <ul className="m-0 mt-1 pl-4 text-s">
                                  {sum.attention.slice(0, 5).map((a) => (
                                    <li key={`${a.target}-${a.text_key}`} className={a.severity === 'error' ? 'text-err' : a.severity === 'warning' ? 'text-warn' : ''}>
                                      {SEV_TEXT[a.severity]}: <span className="mono">{a.target}</span> {titleCase(a.text_key).toLowerCase()} since {formatTime(a.since)}
                                    </li>
                                  ))}
                                  {sum.attention.length > 5 && <li className="sub">and {sum.attention.length - 5} more on the wall page</li>}
                                </ul>
                              )}
                              {legacy > 0 && (
                                <p className="sub m-0 mt-1">
                                  <span aria-hidden="true">L </span>
                                  {legacy} legacy node{legacy === 1 ? '' : 's'}: limited diagnostics
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })
      )}
    </>
  );
}
