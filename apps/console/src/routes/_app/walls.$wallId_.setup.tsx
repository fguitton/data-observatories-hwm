import { type Frame, WallMapping, WallSetup } from '@ove/facility-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { type DragEvent, useMemo, useState } from 'react';
import type { z } from 'zod';

import { ErrorState, Loading } from '~/components/States';
import { hasRole } from '~/lib/access';
import { ApiError, describeError, request, seg } from '~/lib/api';
import { allFramesQuery, frameImageUrl, meQuery, wallMappingQuery, wallQuery, wallSetupQuery } from '~/lib/queries';
import { type Cell, type Draft, flipMachine, isPlaced, type Machine, machineOf, moveMachine, placeRest, pos, unplaceMachine } from '~/lib/wallSetup';

export const Route = createFileRoute('/_app/walls/$wallId_/setup')({
  head: () => ({ meta: [{ title: 'Screen positions · OVE-HWM' }] }),
  component: SetupPage
});

type SetupT = z.infer<typeof WallSetup>;
type FrameT = z.infer<typeof Frame>;

/** What the admin holds: a machine, by the screen they picked it up by. */
type Grab = { node: string; output: string | null };

function SetupPage() {
  const { wallId } = Route.useParams();
  const qc = useQueryClient();
  const wall = useQuery(wallQuery(wallId));
  const me = useQuery(meQuery);
  const setup = useQuery(wallSetupQuery(wallId));
  const mapping = useQuery({ ...wallMappingQuery(wallId), enabled: setup.data === null });
  const framesQ = useQuery({ ...allFramesQuery, enabled: !!setup.data });
  const frames = useMemo(() => new Map((framesQ.data?.items ?? []).map((f) => [f.output, f])), [framesQ.data]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; tone: 'warn' | 'info' } | null>(null);
  const [confirmSave, setConfirmSave] = useState(false);

  const isAdmin = hasRole(me.data, ['administrator']);
  const key = wallSetupQuery(wallId).queryKey;

  async function act<T>(fn: () => Promise<T>, after?: (r: T) => void) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fn();
      after?.(r);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setMessage({ text: 'Someone else changed this setup; you now see their version.', tone: 'warn' });
      else setMessage({ text: describeError(e), tone: 'warn' });
      await qc.invalidateQueries({ queryKey: key });
    } finally {
      setBusy(false);
    }
  }

  const start = (from: 'current' | 'empty') =>
    act(
      () => request(`/walls/${seg(wallId)}/setup`, { method: 'POST', body: { from }, schema: WallSetup }),
      (s) => qc.setQueryData(key, s)
    );

  if (wall.isPending || setup.isPending) return <Loading label="Loading wall setup" rows={6} />;
  if (wall.error) return <ErrorState error={wall.error} onRetry={() => wall.refetch()} />;
  if (setup.error) return <ErrorState error={setup.error} onRetry={() => setup.refetch()} />;
  const w = wall.data;

  return (
    <>
      <h2 className="m-0">Screen positions · {w.name}</h2>
      <p className="sub">
        <Link to="/walls/$wallId" params={{ wallId }}>
          Back to the wall
        </Link>{' '}
        · {w.cols} × {w.rows} screens
      </p>
      {message && (
        <p className={`banner ${message.tone}`} role={message.tone === 'warn' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {setup.data ? (
        <Puzzle
          setup={setup.data}
          frames={frames}
          busy={busy}
          isAdmin={isAdmin}
          confirmSave={confirmSave}
          setConfirmSave={setConfirmSave}
          onDraft={(draft) => {
            const s = setup.data!;
            qc.setQueryData(key, { ...s, draft });
            void act(
              () => request(`/walls/${seg(wallId)}/setup`, { method: 'PUT', body: { draft, version: s.version }, schema: WallSetup }),
              (n) => qc.setQueryData(key, n)
            );
          }}
          onFlash={(node) => void act(() => request(`/walls/${seg(wallId)}/setup/flash`, { method: 'POST', body: { node } }))}
          onSave={() =>
            void act(
              () => request(`/walls/${seg(wallId)}/setup/save`, { method: 'POST', body: { version: setup.data!.version }, schema: WallMapping }),
              (m) => {
                setConfirmSave(false);
                qc.setQueryData(key, null);
                qc.setQueryData(wallMappingQuery(wallId).queryKey, m);
                void qc.invalidateQueries({ queryKey: ['walls'] });
                void qc.invalidateQueries({ queryKey: ['state'] });
                setMessage({ text: 'Saved. The screens show their content again.', tone: 'info' });
              }
            )
          }
          onCancel={() =>
            void act(
              () => request(`/walls/${seg(wallId)}/setup`, { method: 'DELETE' }),
              () => qc.setQueryData(key, null)
            )
          }
        />
      ) : (
        <Current mapping={mapping.data} cols={w.cols} rows={w.rows} isAdmin={isAdmin} busy={busy} onStart={start} />
      )}
    </>
  );
}

function Current(props: {
  mapping: z.infer<typeof WallMapping> | undefined;
  cols: number;
  rows: number;
  isAdmin: boolean;
  busy: boolean;
  onStart: (from: 'current' | 'empty') => void;
}) {
  const { mapping, cols, rows } = props;
  return (
    <>
      <p>
        {mapping?.source === 'setup'
          ? `Positions saved by setup${mapping.updated_by?.person ? ` by ${mapping.updated_by.person}` : ''}${mapping.updated_at ? ` on ${new Date(mapping.updated_at).toLocaleString()}` : ''}.`
          : 'These are the default positions from discovery; nobody has checked them on the wall yet.'}
      </p>
      <div className="setup-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {Array.from({ length: rows }, (_, ri) =>
          Array.from({ length: cols }, (_, ci) => {
            const output = mapping?.positions[pos(ci + 1, ri + 1)];
            return (
              <div key={`${ci}:${ri}`} className={`setup-cell${output ? '' : ' empty'}`}>
                <span className="setup-pos">
                  {ci + 1}:{ri + 1}
                </span>
                {output && <span className="setup-out">{output}</span>}
              </div>
            );
          })
        )}
      </div>
      {props.isAdmin && (
        <div className="card my-4">
          <h3 className="mt-0">Set up screen positions</h3>
          <p>
            Every screen of this wall stops showing content and shows a code, a colour and its piece of one picture. Move the machines here until the picture on the wall is
            whole, then save. Content comes back when you save or cancel.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn primary" disabled={props.busy} onClick={() => props.onStart('current')}>
              Start from the current positions
            </button>
            <button type="button" className="btn" disabled={props.busy} onClick={() => props.onStart('empty')}>
              Start with nothing placed
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function Puzzle(props: {
  setup: SetupT;
  frames: Map<string, FrameT>;
  busy: boolean;
  isAdmin: boolean;
  confirmSave: boolean;
  setConfirmSave: (v: boolean) => void;
  onDraft: (d: Draft) => void;
  onFlash: (node: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { setup, frames, busy } = props;
  const { cols, rows, draft, machines } = setup;
  const [held, setHeld] = useState<Grab | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const heldMachine = held ? machines.find((m) => m.node === held.node) : undefined;
  const unplaced = machines.filter((m) => !isPlaced(draft, m));
  const filled = Object.keys(draft).length;
  const edit = props.isAdmin && !busy;

  const drop = (g: Grab, cell: Cell) => {
    const m = machines.find((x) => x.node === g.node);
    if (!m) return;
    const next = moveMachine(draft, m, g.output, cell, cols, rows);
    if (next) props.onDraft(next);
  };

  const onCell = (cell: Cell, output: string | undefined) => {
    if (!edit) return;
    if (held && heldMachine) {
      const own = output && heldMachine.outputs.some((o) => o.output === output);
      if (own) return setHeld(null);
      drop(held, cell);
      return setHeld(null);
    }
    if (output) {
      const m = machineOf(machines, output);
      if (m) setHeld({ node: m.node, output });
    }
  };

  const dragStart = (e: DragEvent, g: Grab) => {
    e.dataTransfer.setData('application/x-ove-grab', JSON.stringify(g));
    e.dataTransfer.effectAllowed = 'move';
    setHeld(g);
  };
  const dropOn = (e: DragEvent, cell: Cell) => {
    e.preventDefault();
    setDragOver(null);
    const raw = e.dataTransfer.getData('application/x-ove-grab');
    if (!raw || !edit) return;
    drop(JSON.parse(raw) as Grab, cell);
    setHeld(null);
  };

  return (
    <>
      <p>
        Each screen of the wall shows its machine's code and colour, and the piece of the picture this grid puts there. Move machines until the picture on the wall is whole:
        lines meet, the circle is round and the diagonals run corner to corner. Drag a machine, or click it and then click where it goes. {filled} of {cols * rows} positions
        filled.
      </p>
      <div className="setup-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }} aria-label="Wall grid">
        {Array.from({ length: rows }, (_, ri) =>
          Array.from({ length: cols }, (_, ci) => {
            const cell = { c: ci + 1, r: ri + 1 };
            const p = pos(cell.c, cell.r);
            const output = draft[p];
            const m = output ? machineOf(machines, output) : undefined;
            const isHeld = !!m && m.node === held?.node;
            return (
              <button
                key={p}
                type="button"
                className={`setup-cell${output ? '' : ' empty'}${isHeld ? ' held' : ''}${dragOver === p ? ' over' : ''}`}
                style={m ? { background: `hsl(${m.hue} 55% 30%)` } : undefined}
                aria-label={output && m ? `${p}: ${m.code} ${connectorOf(m, output)}` : `${p}: empty`}
                disabled={!props.isAdmin}
                draggable={edit && !!m}
                onDragStart={(e) => m && dragStart(e, { node: m.node, output: output! })}
                onDragEnd={() => setDragOver(null)}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(p);
                }}
                onDragLeave={() => setDragOver((d) => (d === p ? null : d))}
                onDrop={(e) => dropOn(e, cell)}
                onClick={() => onCell(cell, output)}
              >
                {output && frames.get(output) && <img className="setup-img" src={frameImageUrl(output, frames.get(output)!.version)} alt="" draggable={false} />}
                <span className="setup-pos">{p}</span>
                {m && (
                  <span className="setup-code">
                    {m.code}
                    <small>{connectorOf(m, output!)}</small>
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      {heldMachine && (
        <div className="card my-4 flex flex-wrap items-center gap-2" role="group" aria-label="Selected machine">
          <strong style={{ color: `hsl(${heldMachine.hue} 70% 60%)` }}>{heldMachine.code}</strong>
          <span className="sub m-0">
            {heldMachine.node} · {heldMachine.outputs.map((o) => o.connector).join(' / ')} · click a position to move it there
          </span>
          <button type="button" className="btn" disabled={busy} onClick={() => props.onFlash(heldMachine.node)}>
            Flash on the wall
          </button>
          {isPlaced(draft, heldMachine) && heldMachine.outputs.length > 1 && (
            <button type="button" className="btn" disabled={!edit} onClick={() => props.onDraft(flipMachine(draft, heldMachine))}>
              Swap its screens
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={!edit}
            onClick={() => {
              props.onDraft(unplaceMachine(draft, heldMachine));
              setHeld(null);
            }}
          >
            Take off the wall
          </button>
          <button type="button" className="btn link" onClick={() => setHeld(null)}>
            Deselect
          </button>
        </div>
      )}

      <h3>Not placed ({unplaced.length})</h3>
      {unplaced.length === 0 ? (
        <p className="sub">Every machine is on the wall.</p>
      ) : (
        <div className="flex flex-wrap gap-3" aria-label="Machines not placed">
          {unplaced.map((m) => (
            <button
              key={m.node}
              type="button"
              className={`setup-card${held?.node === m.node ? ' held' : ''}`}
              style={{ borderColor: `hsl(${m.hue} 55% 45%)` }}
              draggable={edit}
              disabled={!props.isAdmin}
              onDragStart={(e) => dragStart(e, { node: m.node, output: null })}
              onClick={() => edit && setHeld(held?.node === m.node ? null : { node: m.node, output: null })}
            >
              {m.outputs.map((o) => (
                <span key={o.output} className="setup-card-screen" style={{ background: `hsl(${m.hue} 55% 30%)` }}>
                  {frames.get(o.output) && <img className="setup-img" src={frameImageUrl(o.output, frames.get(o.output)!.version)} alt="" draggable={false} />}
                  <span className="setup-code">
                    {m.code}
                    <small>{o.connector}</small>
                  </span>
                </span>
              ))}
              <span className="setup-card-node">{m.node}</span>
            </button>
          ))}
        </div>
      )}

      {props.isAdmin && (
        <div className="flex flex-wrap gap-2 my-4" role="group" aria-label="Setup actions">
          {unplaced.length > 0 && (
            <button type="button" className="btn" disabled={!edit} onClick={() => props.onDraft(placeRest(draft, machines, cols, rows))}>
              Place the rest
            </button>
          )}
          {props.confirmSave ? (
            <>
              <span className="self-center">
                Save these positions{unplaced.length ? ` (${unplaced.length} machine${unplaced.length === 1 ? '' : 's'} left off the wall)` : ''}? The screens show content again.
              </span>
              <button type="button" className="btn primary" disabled={busy} onClick={props.onSave}>
                Save positions
              </button>
              <button type="button" className="btn" onClick={() => props.setConfirmSave(false)}>
                Not yet
              </button>
            </>
          ) : (
            <button type="button" className="btn primary" disabled={busy} onClick={() => props.setConfirmSave(true)}>
              Save…
            </button>
          )}
          <button type="button" className="btn danger" disabled={busy} onClick={props.onCancel}>
            Cancel setup
          </button>
        </div>
      )}
      <p className="sub">
        Started {new Date(setup.started_at).toLocaleString()}
        {setup.started_by.person ? ` by ${setup.started_by.person}` : ''}. Cancelling keeps the positions saved before.
      </p>
    </>
  );
}

const connectorOf = (m: Machine, output: string) => m.outputs.find((o) => o.output === output)?.connector ?? '';
