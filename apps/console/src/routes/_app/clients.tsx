import { Client, ClientRequest, ClientScope } from '@ove/facility-api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import type { z } from 'zod';

import { Modal } from '~/components/Modal';
import { Empty, ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { describeError, patch, post, seg } from '~/lib/api';
import { clientsQuery, meQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/clients')({
  head: () => ({ meta: [{ title: 'Clients · OVE-HWM' }] }),
  component: ClientsPage
});

type ClientT = z.infer<typeof Client>;
type ScopeT = z.infer<typeof ClientScope>;

const SCOPE_TEXT: Record<ScopeT, string> = {
  'facility:read': 'Read topology, state, events (without page console)',
  'console:read': 'Read page console and exception events',
  'operations:delegated': "Present a person's token to act for them",
  'operations:direct': 'Run operations as itself'
};

function ClientsPage() {
  const me = useQuery(meQuery);
  const q = useQuery(clientsQuery);
  const qc = useQueryClient();
  const [editing, setEditing] = useState<ClientT | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (me.data && !hasRole(me.data, ['administrator'])) {
    return (
      <>
        <h2>Clients</h2>
        <p className="note">This page needs the Administrator role.</p>
      </>
    );
  }
  const done = (msg: string) => {
    setNotice(msg);
    setEditing(null);
    void qc.invalidateQueries({ queryKey: ['clients'] });
  };

  return (
    <>
      <h2>Clients</h2>
      <p className="sub">Machine identities: Vizzy servers, automation, bridges and nodes. Each authenticates with a client certificate and holds scopes.</p>
      <div aria-live="polite" role="status">
        {notice && <p className="banner info">{notice}</p>}
      </div>
      {q.isPending ? (
        <Loading label="Loading clients" />
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.data.length === 0 ? (
        <Empty>No clients.</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Kind</th>
              <th scope="col">Certificate subject</th>
              <th scope="col">Scopes</th>
              <th scope="col">Owner</th>
              <th scope="col">State</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {q.data.map((c) => (
              <tr key={c.id}>
                <td className="mono">{c.id}</td>
                <td>{c.kind}</td>
                <td className="mono break-all">{c.certificate_subject}</td>
                <td className="mono">{c.scopes.join(', ') || '—'}</td>
                <td className="mono">{c.owner}</td>
                <td className={c.active ? '' : 'lvl-warning'}>{c.active ? 'Active' : 'Inactive'}</td>
                <td>
                  {(c.kind === 'vizzy' || c.kind === 'automation') && (
                    <button type="button" className="btn" onClick={() => setEditing(c)}>
                      Edit
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <CreateClient ownerDefault={me.data?.person.id ?? ''} onDone={(c) => done(`Created client ${c.id}.`)} />
      {editing && <EditClient c={editing} onClose={() => setEditing(null)} onDone={(c) => done(`Updated ${c.id}: ${c.active ? 'active' : 'inactive'}, scopes ${c.scopes.join(', ') || 'none'}.`)} />}
    </>
  );
}

function ScopeBoxes({ value, onChange, idPrefix }: { value: Set<ScopeT>; onChange: (s: Set<ScopeT>) => void; idPrefix: string }) {
  return (
    <fieldset className="border-0 p-0 m-0">
      <legend className="label">Scopes</legend>
      {ClientScope.options.map((s) => (
        <label key={s} htmlFor={`${idPrefix}-${s}`} className="flex items-start gap-2 text-s">
          <input
            id={`${idPrefix}-${s}`}
            type="checkbox"
            checked={value.has(s)}
            onChange={(e) => {
              const n = new Set(value);
              if (e.target.checked) n.add(s);
              else n.delete(s);
              onChange(n);
            }}
          />
          <span>
            <span className="mono">{s}</span> <span className="sub">· {SCOPE_TEXT[s]}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function EditClient({ c, onClose, onDone }: { c: ClientT; onClose: () => void; onDone: (c: ClientT) => void }) {
  const [scopes, setScopes] = useState(new Set(c.scopes));
  const [active, setActive] = useState(c.active);
  const m = useMutation({ mutationFn: () => patch(`/clients/${seg(c.id)}`, { scopes: [...scopes], active }, Client), onSuccess: onDone });
  const removing = c.scopes.filter((s) => !scopes.has(s));
  return (
    <Modal title={`Edit ${c.id}`} onClose={onClose}>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          m.mutate();
        }}
      >
        <ScopeBoxes value={scopes} onChange={setScopes} idPrefix="edit" />
        <label className="flex items-center gap-2 text-s">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active
        </label>
        {(!active && c.active) || removing.length > 0 ? (
          <p className="banner warn m-0">
            {!active && c.active ? `${c.id} is refused from its next call. ` : ''}
            {removing.length > 0 ? `It loses ${removing.join(', ')} at its next call.` : ''}
          </p>
        ) : null}
        {m.error && (
          <p className="banner err" role="alert">
            {describeError(m.error)}
          </p>
        )}
        <div className="flex gap-2 justify-end">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={m.isPending}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CreateClient({ ownerDefault, onDone }: { ownerDefault: string; onDone: (c: ClientT) => void }) {
  const [id, setId] = useState('');
  const [kind, setKind] = useState<'vizzy' | 'automation'>('automation');
  const [subject, setSubject] = useState('');
  const [owner, setOwner] = useState(ownerDefault);
  const [scopes, setScopes] = useState<Set<ScopeT>>(new Set(['facility:read']));
  const body = { id: id.trim(), kind, certificate_subject: subject.trim(), scopes: [...scopes], owner: owner.trim() };
  const valid = ClientRequest.safeParse(body).success;
  const m = useMutation({
    mutationFn: () => post('/clients', ClientRequest.parse(body), Client),
    onSuccess: (c) => {
      setId('');
      setSubject('');
      onDone(c);
    }
  });
  return (
    <section className="card mt-8 max-w-xl" aria-labelledby="new-client">
      <h3 id="new-client" className="!mt-0">
        Add client
      </h3>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) m.mutate();
        }}
      >
        <div className="flex gap-3 flex-wrap">
          <div>
            <label className="label" htmlFor="c-id">
              ID
            </label>
            <input id="c-id" className="field mono" required value={id} onChange={(e) => setId(e.target.value)} placeholder="vizzy-staging" />
          </div>
          <div>
            <label className="label" htmlFor="c-kind">
              Kind
            </label>
            <select id="c-kind" className="field" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="automation">Automation</option>
              <option value="vizzy">Vizzy</option>
            </select>
          </div>
        </div>
        <div>
          <label className="label" htmlFor="c-subject">
            Certificate subject
          </label>
          <input id="c-subject" className="field w-full mono" required value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="CN=vizzy-staging,O=…" />
        </div>
        <div>
          <label className="label" htmlFor="c-owner">
            Owner (person ID)
          </label>
          <input id="c-owner" className="field mono" required value={owner} onChange={(e) => setOwner(e.target.value)} />
        </div>
        <ScopeBoxes value={scopes} onChange={setScopes} idPrefix="new" />
        {m.error && <ErrorState error={m.error} title="Not created." />}
        <div>
          <button type="submit" className="btn primary" disabled={!valid || m.isPending}>
            Add client
          </button>
        </div>
      </form>
    </section>
  );
}
