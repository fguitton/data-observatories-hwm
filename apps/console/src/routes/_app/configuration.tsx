import { Configuration } from '@ove/facility-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { type ChangeEvent, useState } from 'react';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';

import { Age, ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { ApiError, describeError, request, seg } from '~/lib/api';
import { configurationHistoryQuery, configurationQuery, meQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/configuration')({
  head: () => ({ meta: [{ title: 'Configuration · OVE-HWM' }] }),
  component: ConfigurationPage
});

type ConfigT = z.infer<typeof Configuration>;
type Issue = { object: string; path: string; message: string };
type Obj = Record<string, unknown>;

const LISTS = [
  { kind: 'sites', label: 'Sites' },
  { kind: 'rooms', label: 'Rooms' },
  { kind: 'walls', label: 'Walls' },
  { kind: 'nodes', label: 'Nodes' },
  { kind: 'policies', label: 'Browser policies' }
] as const;
const SINGLES = [
  { kind: 'images', label: 'Image rings' },
  { kind: 'models', label: 'Models' }
] as const;

/** What is being edited: one object of a list (new when `id` is null), or images/models. */
type Editing = { kind: string; id: string | null; text: string };

const issuesOf = (e: unknown): Issue[] => (e instanceof ApiError && Array.isArray(e.details) ? (e.details as Issue[]).filter((i) => i && typeof i.object === 'string') : []);

function ConfigurationPage() {
  const me = useQuery(meQuery);
  const isAdmin = hasRole(me.data, ['administrator']);
  const q = useQuery({ ...configurationQuery, enabled: isAdmin });
  const history = useQuery({ ...configurationHistoryQuery, enabled: isAdmin });
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'warn'; issues?: Issue[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);

  if (me.data && !isAdmin) {
    return (
      <>
        <h2>Configuration</h2>
        <p className="note">This page needs the Administrator role over all sites.</p>
      </>
    );
  }
  if (q.isPending) return <Loading label="Loading the configuration" rows={6} />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const c = q.data;

  async function send(fn: () => Promise<ConfigT>, ok: (c: ConfigT) => string) {
    setBusy(true);
    setNotice(null);
    try {
      const next = await fn();
      qc.setQueryData(configurationQuery.queryKey, next);
      setNotice({ text: ok(next), tone: 'info' });
      setEditing(null);
      setConfirm(null);
      void qc.invalidateQueries({ queryKey: ['configuration', 'history'] });
      void qc.invalidateQueries({ queryKey: ['walls'] });
      void qc.invalidateQueries({ queryKey: ['rooms'] });
      void qc.invalidateQueries({ queryKey: ['sites'] });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) void q.refetch();
      setNotice({ text: describeError(e), tone: 'warn', issues: issuesOf(e) });
    } finally {
      setBusy(false);
    }
  }

  const save = (ed: Editing) => {
    let object: unknown;
    try {
      object = JSON.parse(ed.text);
    } catch (e) {
      setNotice({ text: `This is not valid JSON: ${(e as Error).message}`, tone: 'warn' });
      return;
    }
    const id = ed.id ?? (object as { id?: unknown })?.id;
    const single = SINGLES.some((s) => s.kind === ed.kind);
    if (!single && (typeof id !== 'string' || !id)) {
      setNotice({ text: 'The object needs an "id".', tone: 'warn' });
      return;
    }
    const path = single ? `/configuration/${ed.kind}` : `/configuration/${ed.kind}/${seg(id as string)}`;
    void send(() => request(path, { method: 'PUT', body: { object, version: c.version }, schema: Configuration }), (n) => `Saved ${single ? ed.kind : `${ed.kind}/${id}`} as version ${n.version}.`);
  };

  const exportIt = () => {
    const blob = new Blob([JSON.stringify(c.configuration, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ove-hwm-configuration-v${c.version}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const importIt = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    let configuration: unknown;
    try {
      // YAML is a superset of JSON: one parser reads both
      configuration = parseYaml(await file.text());
    } catch (err) {
      setNotice({ text: `${file.name} is not valid YAML or JSON: ${(err as Error).message}`, tone: 'warn' });
      return;
    }
    void send(() => request('/configuration', { method: 'PUT', body: { configuration, version: c.version }, schema: Configuration }), (n) => `Imported ${file.name} as version ${n.version}.`);
  };

  const conf = c.configuration as Record<string, Obj[] | Obj>;

  return (
    <>
      <h2>Configuration</h2>
      <p className="sub">
        Sites, rooms, walls, nodes, browser policies, image rings and models, kept in MongoDB. Each change is checked as a whole before it is stored and audited, and every version is
        kept. Machines enrolled under Machines and screen positions saved by wall setup are kept alongside and override what is here.
      </p>
      <p>
        {c.version ? (
          <>
            Version <strong>{c.version}</strong>, changed <Age at={c.updated_at} threshold={Infinity} />
            {c.updated_by ? ` by ${c.updated_by.person ?? c.updated_by.via}` : ''}.
          </>
        ) : (
          'No configuration yet: import one to start.'
        )}
      </p>
      <div className="flex flex-wrap gap-2 my-4" role="group" aria-label="Whole configuration">
        <button type="button" className="btn" onClick={exportIt} disabled={!c.version}>
          Export as JSON
        </button>
        <label className="btn">
          Import a file (JSON or YAML)…
          <input type="file" accept="application/json,.json,.yaml,.yml" className="sr-only" onChange={(e) => void importIt(e)} disabled={busy} />
        </label>
      </div>
      <div aria-live="polite" role="status">
        {notice && (
          <div className={`banner ${notice.tone}`}>
            {notice.text}
            {notice.issues && notice.issues.length > 0 && (
              <ul className="m-0 mt-2">
                {notice.issues.slice(0, 30).map((i, k) => (
                  <li key={k}>
                    <span className="mono">
                      {i.object}
                      {i.path ? ` · ${i.path}` : ''}
                    </span>
                    : {i.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      {editing && (
        <section className="card my-4" aria-label="Editor">
          <h3 className="mt-0">{editing.id === null && LISTS.some((l) => l.kind === editing.kind) ? `New in ${editing.kind}` : editing.id ? `${editing.kind}/${editing.id}` : editing.kind}</h3>
          <textarea
            className="field mono w-full"
            rows={Math.min(30, Math.max(8, editing.text.split('\n').length + 1))}
            value={editing.text}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
            spellCheck={false}
            aria-label="Object as JSON"
          />
          <div className="flex flex-wrap gap-2 mt-2">
            <button type="button" className="btn primary" disabled={busy} onClick={() => save(editing)}>
              Save as version {c.version + 1}
            </button>
            <button type="button" className="btn" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </section>
      )}

      {LISTS.map(({ kind, label }) => {
        const items = (conf[kind] as Obj[]) ?? [];
        return (
          <section key={kind} className="my-4">
            <div className="flex items-baseline gap-3">
              <h3 className="m-0">
                {label} ({items.length})
              </h3>
              <button type="button" className="btn link" onClick={() => setEditing({ kind, id: null, text: JSON.stringify({ id: '' }, null, 2) })}>
                Add
              </button>
            </div>
            {items.length > 0 && (
              <table className="tbl">
                <tbody>
                  {items.map((o) => {
                    const id = String(o.id);
                    const key = `${kind}/${id}`;
                    return (
                      <tr key={key}>
                        <td className="mono">{id}</td>
                        <td>{typeof o.name === 'string' ? o.name : ''}</td>
                        <td className="text-right">
                          <span className="inline-flex flex-wrap gap-2 justify-end">
                            <button type="button" className="btn" onClick={() => setEditing({ kind, id, text: JSON.stringify(o, null, 2) })}>
                              Edit
                            </button>
                            {confirm === key ? (
                              <>
                                <button
                                  type="button"
                                  className="btn danger"
                                  disabled={busy}
                                  onClick={() =>
                                    void send(
                                      () => request(`/configuration/${kind}/${seg(id)}`, { method: 'DELETE', query: { version: c.version }, schema: Configuration }),
                                      (n) => `Deleted ${key}; version ${n.version}.`
                                    )
                                  }
                                >
                                  Delete {id}
                                </button>
                                <button type="button" className="btn link" onClick={() => setConfirm(null)}>
                                  Keep it
                                </button>
                              </>
                            ) : (
                              <button type="button" className="btn" onClick={() => setConfirm(key)}>
                                Delete…
                              </button>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        );
      })}
      {SINGLES.map(({ kind, label }) => (
        <section key={kind} className="my-4">
          <div className="flex items-baseline gap-3">
            <h3 className="m-0">{label}</h3>
            <button type="button" className="btn link" onClick={() => setEditing({ kind, id: null, text: JSON.stringify(conf[kind] ?? {}, null, 2) })}>
              Edit
            </button>
          </div>
          <p className="sub mono m-0">{Object.keys(((conf[kind] as Obj)?.[kind === 'images' ? 'rings' : 'nodes'] as Obj) ?? {}).join(', ') || '—'}</p>
        </section>
      ))}

      <h3>History</h3>
      {history.isPending ? (
        <Loading label="Loading history" />
      ) : history.error ? (
        <ErrorState error={history.error} onRetry={() => history.refetch()} />
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Version</th>
              <th scope="col">Change</th>
              <th scope="col">By</th>
              <th scope="col">When</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {history.data.items.map((h) => {
              const key = `restore-${h.version}`;
              return (
                <tr key={h.version}>
                  <td className="mono">{h.version}</td>
                  <td>
                    {h.action}
                    {h.object ? <span className="mono"> {h.object}</span> : ''}
                  </td>
                  <td className="mono">{h.by.person ?? h.by.via}</td>
                  <td>
                    <Age at={h.at} threshold={Infinity} />
                  </td>
                  <td>
                    {h.version === c.version ? (
                      <span className="sub m-0">in use</span>
                    ) : confirm === key ? (
                      <span className="inline-flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="btn primary"
                          disabled={busy}
                          onClick={() =>
                            void send(
                              () => request(`/configuration/history/${h.version}/restore`, { method: 'POST', body: { version: c.version }, schema: Configuration }),
                              (n) => `Restored version ${h.version} as version ${n.version}.`
                            )
                          }
                        >
                          Restore version {h.version}
                        </button>
                        <button type="button" className="btn link" onClick={() => setConfirm(null)}>
                          Keep the current one
                        </button>
                      </span>
                    ) : (
                      <button type="button" className="btn" onClick={() => setConfirm(key)}>
                        Restore…
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
