import { EnrolledMachine, type Enrolment } from '@ove/facility-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';

import { Age, Empty, ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { describeError, request, seg } from '~/lib/api';
import { enrolmentsQuery, machinesQuery, meQuery, sitesQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/machines')({
  head: () => ({ meta: [{ title: 'Machines · OVE-HWM' }] }),
  component: MachinesPage
});

function MachinesPage() {
  const me = useQuery(meQuery);
  const isAdmin = hasRole(me.data, ['administrator']);
  const enrolments = useQuery({ ...enrolmentsQuery, enabled: isAdmin });
  const machines = useQuery({ ...machinesQuery, enabled: isAdmin });
  const qc = useQueryClient();
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'warn' } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  if (me.data && !isAdmin) {
    return (
      <>
        <h2>Machines</h2>
        <p className="note">This page needs the Administrator role.</p>
      </>
    );
  }

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    setNotice(null);
    try {
      await fn();
      setNotice({ text: ok, tone: 'info' });
    } catch (e) {
      setNotice({ text: describeError(e), tone: 'warn' });
    } finally {
      setBusy(null);
      await qc.invalidateQueries({ queryKey: ['enrolments'] });
      await qc.invalidateQueries({ queryKey: ['machines'] });
    }
  }

  const waiting = enrolments.data?.items.filter((e) => e.status === 'pending') ?? [];
  const refused = enrolments.data?.items.filter((e) => e.status === 'refused') ?? [];

  return (
    <>
      <h2>Machines</h2>
      <p className="sub">
        A machine that is not enrolled shows a code on its screens and waits here. Check the code, then approve it; its screens are placed on a wall afterwards with wall setup.
      </p>
      <div aria-live="polite" role="status">
        {notice && <p className={`banner ${notice.tone}`}>{notice.text}</p>}
      </div>

      <h3>Waiting for enrolment ({waiting.length})</h3>
      {enrolments.isPending ? (
        <Loading label="Loading machines waiting" />
      ) : enrolments.error ? (
        <ErrorState error={enrolments.error} onRetry={() => enrolments.refetch()} />
      ) : waiting.length === 0 ? (
        <Empty>No machine is waiting. A new machine appears here when it first connects.</Empty>
      ) : (
        <div className="flex flex-col gap-3">
          {waiting.map((e) => (
            <Waiting
              key={e.fingerprint}
              e={e}
              busy={busy === e.fingerprint}
              onApprove={(body) =>
                act(
                  e.fingerprint,
                  () => request(`/enrolments/${seg(e.fingerprint)}/approve`, { method: 'POST', body, schema: EnrolledMachine }),
                  `${e.node} is enrolled. Place its screens with Set up screen positions on its wall.`
                )
              }
              onRefuse={() => act(e.fingerprint, () => request(`/enrolments/${seg(e.fingerprint)}/refuse`, { method: 'POST' }), `${e.node} (${e.code}) is refused.`)}
            />
          ))}
        </div>
      )}

      {refused.length > 0 && (
        <>
          <h3>Refused ({refused.length})</h3>
          <table className="tbl">
            <thead>
              <tr>
                <th scope="col">Code</th>
                <th scope="col">Asks to be</th>
                <th scope="col">Last tried</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {refused.map((e) => (
                <tr key={e.fingerprint}>
                  <td className="mono">{e.code}</td>
                  <td className="mono">{e.node}</td>
                  <td>
                    <Age at={e.last_seen} threshold={Infinity} />
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy === e.fingerprint}
                      onClick={() => act(e.fingerprint, () => request(`/enrolments/${seg(e.fingerprint)}`, { method: 'DELETE' }), `Forgot ${e.code}; it can ask again.`)}
                    >
                      Forget
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3>Enrolled here</h3>
      {machines.isPending ? (
        <Loading label="Loading enrolled machines" />
      ) : machines.error ? (
        <ErrorState error={machines.error} onRetry={() => machines.refetch()} />
      ) : machines.data.items.length === 0 ? (
        <Empty>No machine has been enrolled in the console yet.</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Node</th>
              <th scope="col">Site</th>
              <th scope="col">Code</th>
              <th scope="col">Screens</th>
              <th scope="col">Serial</th>
              <th scope="col">Enrolled</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {machines.data.items.map((m) => (
              <tr key={m.node}>
                <td className="mono">{m.node}</td>
                <td className="mono">{m.site}</td>
                <td className="mono">{m.code}</td>
                <td className="mono">{m.outputs.map((o) => o.connector).join(' / ')}</td>
                <td className="mono">{m.serial}</td>
                <td>
                  <Age at={m.enrolled_at} threshold={Infinity} />
                </td>
                <td>
                  <Unenrol node={m.node} busy={busy === m.node} onConfirm={() => act(m.node, () => request(`/machines/${seg(m.node)}`, { method: 'DELETE' }), `${m.node} is unenrolled.`)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function Waiting(props: { e: Enrolment; busy: boolean; onApprove: (body: { site?: string; replace?: boolean }) => void; onRefuse: () => void }) {
  const { e } = props;
  const sites = useQuery({ ...sitesQuery, enabled: !e.site });
  const [site, setSite] = useState('');
  const same = e.matches.find((m) => m.by.includes('id'));
  const f = e.facts;
  return (
    <section className="card" aria-label={`Machine ${e.code}`}>
      <div className="flex flex-wrap items-baseline gap-3">
        <span className="mono" style={{ fontSize: '2rem', fontWeight: 700, letterSpacing: '0.05em' }}>
          {e.code}
        </span>
        <span className="mono">{e.node}</span>
        <span className={`pill ${e.connected ? 'ok' : ''}`}>{e.connected ? 'Connected, waiting' : 'Not connected now'}</span>
        <span className="sub m-0">
          {e.site ? `${e.site}${e.via_bridge ? ` through ${e.via_bridge}` : ''}` : 'connected directly'} · first seen <Age at={e.first_seen} threshold={Infinity} /> · from {e.remote}
        </span>
      </div>
      <p className="sub">Check that the code on the machine's screens is the one above before approving.</p>
      {f && (
        <dl className="grid gap-x-4 gap-y-1 text-s" style={{ gridTemplateColumns: 'max-content 1fr' }}>
          <dt>Host name</dt>
          <dd className="mono m-0">{f.hostname}</dd>
          <dt>Model</dt>
          <dd className="m-0">{f.model ?? '—'}</dd>
          <dt>Serial</dt>
          <dd className="mono m-0">{f.serial ?? '—'}</dd>
          <dt>Network cards</dt>
          <dd className="mono m-0">{f.macs.join(', ') || '—'}</dd>
          <dt>System</dt>
          <dd className="m-0">{f.os ?? '—'}</dd>
          <dt>Screens</dt>
          <dd className="m-0">
            {f.monitors.length === 0
              ? 'none reported'
              : f.monitors.map((m) => (
                  <div key={m.connector}>
                    <span className="mono">{m.connector}</span> {m.mode ?? ''}
                    {m.edid && (m.edid.make || m.edid.model || m.edid.serial) ? ` · ${[m.edid.make, m.edid.model].filter(Boolean).join(' ')}${m.edid.serial ? `, serial ${m.edid.serial}` : ''}` : ''}
                  </div>
                ))}
          </dd>
        </dl>
      )}
      {e.matches.length > 0 && (
        <p className="banner warn">
          {e.matches.map((m) => `Same ${m.by.join(', ')} as ${m.node}`).join('; ')}.{' '}
          {same ? `Approving gives ${same.node} this new key (a re-imaged or replaced machine); the old key stops working.` : 'Check it is not the same machine under another name.'}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!e.site && (
          <label className="flex items-center gap-2">
            Site
            <select className="field" value={site} onChange={(ev) => setSite(ev.target.value)}>
              <option value="">Choose…</option>
              {sites.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          className="btn primary"
          disabled={props.busy || (!e.site && !site)}
          onClick={() => props.onApprove({ ...(e.site ? {} : { site }), ...(same ? { replace: true } : {}) })}
        >
          {same ? `Approve as the new key of ${same.node}` : `Approve ${e.node}`}
        </button>
        <button type="button" className="btn" disabled={props.busy} onClick={props.onRefuse}>
          Refuse
        </button>
      </div>
    </section>
  );
}

function Unenrol(props: { node: string; busy: boolean; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button type="button" className="btn" onClick={() => setAsking(true)}>
        Unenrol…
      </button>
    );
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="text-s">Its screens stop showing content until it is enrolled again.</span>
      <button type="button" className="btn danger" disabled={props.busy} onClick={props.onConfirm}>
        Unenrol {props.node}
      </button>
      <button type="button" className="btn link" onClick={() => setAsking(false)}>
        Keep it
      </button>
    </span>
  );
}
