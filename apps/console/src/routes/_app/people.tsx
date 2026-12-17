import { Grant, GrantRequest, Person, PersonRequest, Role } from '@ove/facility-api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';

import { Modal } from '~/components/Modal';
import { Empty, ErrorState, Loading } from '~/components/States';
import { hasRole, scopeLabel } from '~/lib/access';
import { del, describeError, patch, post, seg } from '~/lib/api';
import { ago, formatFull, formatTime, localInputToIso, ROLE_LABEL } from '~/lib/format';
import { useNow } from '~/lib/hooks';
import { grantsQuery, meQuery, peopleAllQuery, roomsQuery, sitesQuery, wallsQuery } from '~/lib/queries';
import { termReview } from '~/lib/review';

export const Route = createFileRoute('/_app/people')({
  head: () => ({ meta: [{ title: 'People and grants · OVE-HWM' }] }),
  component: PeoplePage
});

type PersonT = z.infer<typeof Person>;
type GrantT = z.infer<typeof Grant>;

function PeoplePage() {
  const me = useQuery(meQuery);
  const people = useQuery(peopleAllQuery);
  const grants = useQuery(grantsQuery);
  const qc = useQueryClient();
  const now = useNow(60_000);
  const [removing, setRemoving] = useState<GrantT | null>(null);
  const [suspending, setSuspending] = useState<PersonT | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  if (me.data && !hasRole(me.data, ['administrator'])) {
    return (
      <>
        <h2>People and grants</h2>
        <p className="note">This page needs the Administrator role.</p>
      </>
    );
  }

  const byId = new Map((people.data ?? []).map((p) => [p.id, p]));
  const nameOf = (id: string) => byId.get(id)?.name ?? id;
  const review = termReview(grants.data ?? [], now);
  const f = filter.trim().toLowerCase();
  const shown = f ? review.filter((r) => `${nameOf(r.grant.subject.id)} ${r.grant.subject.id} ${r.grant.role} ${scopeLabel(r.grant.scope)}`.toLowerCase().includes(f)) : review;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['grants'] });
    void qc.invalidateQueries({ queryKey: ['people'] });
    void qc.invalidateQueries({ queryKey: ['me'] });
    void qc.invalidateQueries({ queryKey: ['allowed'] });
  };

  return (
    <>
      <h2>People and grants</h2>
      <p className="sub">Grants are the only way to give authority. Authority is the union of grants whose scope covers the target.</p>
      <div aria-live="polite" role="status">
        {notice && <p className="banner info">{notice}</p>}
      </div>

      <h3>Term review</h3>
      <p className="sub">
        Every grant with its last use, least recently used first. Confirm each by leaving it, or remove it. Grants unused for 90 days and grants expiring within 7 days are
        marked.
      </p>
      <div className="my-3">
        <label className="label" htmlFor="grant-filter">
          Filter grants
        </label>
        <input id="grant-filter" className="field w-72" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Name, role or scope" />
      </div>
      {grants.isPending ? (
        <Loading label="Loading grants" rows={5} />
      ) : grants.error ? (
        <ErrorState error={grants.error} onRetry={() => grants.refetch()} />
      ) : shown.length === 0 ? (
        <Empty>{f ? 'No grants match.' : 'No grants.'}</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">Role</th>
              <th scope="col">Scope</th>
              <th scope="col">Granted</th>
              <th scope="col">Expires</th>
              <th scope="col">Last used</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map(({ grant: g, unused, expiringSoon, expired }) => (
              <tr key={g.id}>
                <td>
                  {nameOf(g.subject.id)}
                  {g.subject.kind === 'group' && <span className="sub"> (group)</span>}
                </td>
                <td>{ROLE_LABEL[g.role]}</td>
                <td>{scopeLabel(g.scope)}</td>
                <td>
                  <span title={formatFull(g.created_at)}>{formatTime(g.created_at)}</span>
                  <div className="sub">
                    by {nameOf(g.granted_by)}: {g.reason}
                  </div>
                </td>
                <td className={expired ? 'text-err' : expiringSoon ? 'lvl-warning' : ''}>
                  {g.expires_at ? formatTime(g.expires_at) : '—'}
                  {expired ? ' (expired)' : expiringSoon ? ' (within 7 days)' : ''}
                </td>
                <td className={unused ? 'lvl-warning' : ''}>
                  {g.last_used ? ago(g.last_used, now) : 'Never'}
                  {unused ? ' · unused 90 days' : ''}
                </td>
                <td>
                  <button type="button" className="btn" onClick={() => setRemoving(g)} aria-label={`Remove ${ROLE_LABEL[g.role]} on ${scopeLabel(g.scope)} from ${nameOf(g.subject.id)}`}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>People</h3>
      {people.isPending ? (
        <Loading label="Loading people" />
      ) : people.error ? (
        <ErrorState error={people.error} onRetry={() => people.refetch()} />
      ) : people.data.length === 0 ? (
        <Empty>No people yet. Invite the first below.</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Status</th>
              <th scope="col">Sign-in</th>
              <th scope="col">Expires</th>
              <th scope="col">Last seen</th>
              <th scope="col">Grants</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {people.data.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.name}
                  <div className="sub mono">{p.id}</div>
                </td>
                <td>{p.email}</td>
                <td className={p.status !== 'active' ? 'lvl-warning' : ''}>{p.status}</td>
                <td>{p.source}</td>
                <td>{p.expires_at ? formatTime(p.expires_at) : '—'}</td>
                <td>{p.last_seen ? ago(p.last_seen, now) : 'Never'}</td>
                <td>{(grants.data ?? []).filter((g) => g.subject.kind === 'person' && g.subject.id === p.id).length}</td>
                <td>
                  {p.status !== 'expired' && p.id !== me.data?.person.id && (
                    <button type="button" className="btn" onClick={() => setSuspending(p)}>
                      {p.status === 'active' ? 'Suspend' : 'Reactivate'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="grid gap-6 mt-8" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))' }}>
        <InvitePerson
          onDone={(p) => {
            setNotice(`Invited ${p.name}. They can sign in with ${p.email} once they hold a grant.`);
            refresh();
          }}
        />
        <AddGrant
          people={people.data ?? []}
          onDone={(g) => {
            setNotice(`Granted ${ROLE_LABEL[g.role]} on ${scopeLabel(g.scope)} to ${nameOf(g.subject.id)}.`);
            refresh();
          }}
        />
      </div>

      {removing && (
        <RemoveGrant
          grant={removing}
          personName={nameOf(removing.subject.id)}
          onClose={() => setRemoving(null)}
          onDone={() => {
            setNotice(`Removed ${ROLE_LABEL[removing.role]} on ${scopeLabel(removing.scope)} from ${nameOf(removing.subject.id)}. It applies from their next call.`);
            setRemoving(null);
            refresh();
          }}
        />
      )}
      {suspending && (
        <SuspendPerson
          person={suspending}
          onClose={() => setSuspending(null)}
          onDone={(p) => {
            setNotice(`${p.name} is now ${p.status}.`);
            setSuspending(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

function RemoveGrant({ grant, personName, onClose, onDone }: { grant: GrantT; personName: string; onClose: () => void; onDone: () => void }) {
  const m = useMutation({ mutationFn: () => del(`/grants/${seg(grant.id)}`), onSuccess: onDone });
  return (
    <Modal title={`Remove ${ROLE_LABEL[grant.role]} from ${personName}`} onClose={onClose}>
      <p className="text-s">
        {personName} loses {ROLE_LABEL[grant.role]} on {scopeLabel(grant.scope)} at their next call, in this console, in Vizzy Operations and in any connected app. Other grants they
        hold are unchanged. Last used: {grant.last_used ? formatTime(grant.last_used) : 'never'}.
      </p>
      {m.error && (
        <p className="banner err" role="alert">
          {describeError(m.error)}
        </p>
      )}
      <div className="flex gap-2 justify-end mt-4">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn danger" onClick={() => m.mutate()} disabled={m.isPending}>
          {m.isPending ? 'Removing…' : 'Remove grant'}
        </button>
      </div>
    </Modal>
  );
}

function SuspendPerson({ person, onClose, onDone }: { person: PersonT; onClose: () => void; onDone: (p: PersonT) => void }) {
  const next = person.status === 'active' ? 'suspended' : 'active';
  const m = useMutation({ mutationFn: () => patch(`/people/${seg(person.id)}`, { status: next }, Person), onSuccess: onDone });
  return (
    <Modal title={`${next === 'suspended' ? 'Suspend' : 'Reactivate'} ${person.name}`} onClose={onClose}>
      <p className="text-s">
        {next === 'suspended'
          ? `${person.name} can no longer sign in, and every app connected for them stops at its next call. Their grants are kept for when they return.`
          : `${person.name} can sign in again and their grants apply again.`}
      </p>
      {m.error && (
        <p className="banner err" role="alert">
          {describeError(m.error)}
        </p>
      )}
      <div className="flex gap-2 justify-end mt-4">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={`btn ${next === 'suspended' ? 'danger' : 'primary'}`} onClick={() => m.mutate()} disabled={m.isPending}>
          {next === 'suspended' ? 'Suspend' : 'Reactivate'}
        </button>
      </div>
    </Modal>
  );
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);

function InvitePerson({ onDone }: { onDone: (p: PersonT) => void }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [id, setId] = useState('');
  const [expires, setExpires] = useState('');
  const body = { id: id || (name ? `p-${slug(name)}` : ''), name: name.trim(), email: email.trim(), expires_at: localInputToIso(expires) ?? null };
  const valid = PersonRequest.safeParse(body);
  const m = useMutation({
    mutationFn: () => post('/people', PersonRequest.parse(body), Person),
    onSuccess: (p) => {
      setName('');
      setEmail('');
      setId('');
      setExpires('');
      onDone(p);
    }
  });
  return (
    <section className="card" aria-labelledby="invite">
      <h3 id="invite" className="!mt-0">
        Invite person
      </h3>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid.success) m.mutate();
        }}
      >
        <div>
          <label className="label" htmlFor="inv-name">
            Name
          </label>
          <input id="inv-name" className="field w-full" required value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="inv-email">
            Email
          </label>
          <input id="inv-email" type="email" className="field w-full" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="inv-id">
            ID (lower-case, stable)
          </label>
          <input id="inv-id" className="field w-full mono" value={id} placeholder={body.id} onChange={(e) => setId(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="inv-exp">
            Account expires (optional; required for contractors)
          </label>
          <input id="inv-exp" type="datetime-local" className="field" value={expires} onChange={(e) => setExpires(e.target.value)} />
        </div>
        {m.error && <ErrorState error={m.error} title="Not invited." />}
        <div>
          <button type="submit" className="btn primary" disabled={!valid.success || m.isPending}>
            Invite
          </button>
        </div>
      </form>
    </section>
  );
}

function AddGrant({ people, onDone }: { people: PersonT[]; onDone: (g: GrantT) => void }) {
  const sites = useQuery(sitesQuery);
  const rooms = useQuery(roomsQuery);
  const walls = useQuery(wallsQuery);
  const [person, setPerson] = useState('');
  const [role, setRole] = useState<z.infer<typeof Role>>('viewer');
  const [kind, setKind] = useState<'all' | 'site' | 'room' | 'wall'>('all');
  const [scopeId, setScopeId] = useState('');
  const [reason, setReason] = useState('');
  const [expires, setExpires] = useState('');
  const body = {
    subject: { kind: 'person' as const, id: person },
    role,
    scope: { kind, id: kind === 'all' ? null : scopeId },
    reason: reason.trim(),
    expires_at: localInputToIso(expires) ?? null
  };
  const valid = GrantRequest.safeParse(body).success && !!person && (kind === 'all' || !!scopeId);
  const m = useMutation({
    mutationFn: () => post('/grants', GrantRequest.parse(body), Grant),
    onSuccess: (g) => {
      setReason('');
      onDone(g);
    }
  });
  const options = kind === 'site' ? sites.data : kind === 'room' ? rooms.data : kind === 'wall' ? walls.data : [];
  return (
    <section className="card" aria-labelledby="add-grant">
      <h3 id="add-grant" className="!mt-0">
        Add grant
      </h3>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (GrantRequest.safeParse(body).success) m.mutate();
        }}
      >
        <div>
          <label className="label" htmlFor="g-person">
            Person
          </label>
          <select id="g-person" className="field w-full" required value={person} onChange={(e) => setPerson(e.target.value)}>
            <option value="">Choose…</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.email})
              </option>
            ))}
          </select>
        </div>
        <div className="flex gap-3 flex-wrap">
          <div>
            <label className="label" htmlFor="g-role">
              Role
            </label>
            <select id="g-role" className="field" value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
              {Role.options.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="g-kind">
              Scope
            </label>
            <select
              id="g-kind"
              className="field"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as typeof kind);
                setScopeId('');
              }}
            >
              <option value="all">All sites</option>
              <option value="site">Site</option>
              <option value="room">Room</option>
              <option value="wall">Wall</option>
            </select>
          </div>
          {kind !== 'all' && (
            <div>
              <label className="label" htmlFor="g-scope">
                {kind.charAt(0).toUpperCase() + kind.slice(1)}
              </label>
              <select id="g-scope" className="field" required value={scopeId} onChange={(e) => setScopeId(e.target.value)}>
                <option value="">Choose…</option>
                {(options ?? []).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        {(role === 'room_power' || role === 'administrator') && <p className="sub m-0">This role requires a second factor at sign-in.</p>}
        <div>
          <label className="label" htmlFor="g-exp">
            Expires (required for contractors)
          </label>
          <input id="g-exp" type="datetime-local" className="field" value={expires} onChange={(e) => setExpires(e.target.value)} />
          {!expires && <p className="sub m-0 mt-1">No expiry: the grant lasts until removed and appears in every term review.</p>}
        </div>
        <div>
          <label className="label" htmlFor="g-reason">
            Reason (required, kept in the audit log)
          </label>
          <input id="g-reason" className="field w-full" required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        {m.error && <ErrorState error={m.error} title="Not granted." />}
        <div>
          <button type="submit" className="btn primary" disabled={!valid || m.isPending}>
            Add grant
          </button>
        </div>
      </form>
    </section>
  );
}

