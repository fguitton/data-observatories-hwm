import { Hold, HoldRequest } from '@ove/facility-api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import type { z } from 'zod';

import { Modal } from '~/components/Modal';
import { Empty, ErrorState, Loading } from '~/components/States';
import { canHold } from '~/lib/access';
import { del, describeError, post, seg } from '~/lib/api';
import { formatFull, formatTime, isoToLocalInput, localInputToIso } from '~/lib/format';
import { allowedQuery, holdsQuery, roomsQuery, scheduleQuery, wallsQuery } from '~/lib/queries';

export const Route = createFileRoute('/_app/schedule')({
  validateSearch: (s: Record<string, unknown>): { wall?: string } => ({ wall: typeof s.wall === 'string' ? s.wall : undefined }),
  head: () => ({ meta: [{ title: 'Schedule and holds · OVE-HWM' }] }),
  component: SchedulePage
});

type HoldT = z.infer<typeof Hold>;

function SchedulePage() {
  const { wall: presetWall } = Route.useSearch();
  const qc = useQueryClient();
  const rooms = useQuery(roomsQuery);
  const walls = useQuery(wallsQuery);
  const allowed = useQuery(allowedQuery());
  const range = useMemo(() => {
    const from = new Date();
    return { from: from.toISOString(), to: new Date(from.getTime() + 8 * 86_400_000).toISOString() };
  }, []);
  const schedule = useQuery(scheduleQuery(range));
  const holds = useQuery(holdsQuery());
  const [ending, setEnding] = useState<HoldT | null>(null);

  const wallById = new Map((walls.data ?? []).map((w) => [w.id, w]));
  const roomById = new Map((rooms.data ?? []).map((r) => [r.id, r]));
  const idsFor = (wallId: string) => {
    const w = wallById.get(wallId);
    const r = w ? roomById.get(w.room) : undefined;
    return [wallId, w?.room, r?.site];
  };
  const holdableWalls = (walls.data ?? []).filter((w) => canHold(allowed.data, idsFor(w.id)));

  return (
    <>
      <h2>Schedule and holds</h2>
      <p className="sub">The weekly schedule is part of each room in the configuration. Holds change it for a while without editing it.</p>

      <h3>Next transitions</h3>
      {rooms.isPending || schedule.isPending ? (
        <Loading label="Loading schedule" />
      ) : rooms.error || schedule.error ? (
        <ErrorState
          error={rooms.error ?? schedule.error}
          onRetry={() => {
            void rooms.refetch();
            void schedule.refetch();
          }}
        />
      ) : rooms.data!.length === 0 ? (
        <Empty>No rooms.</Empty>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Room</th>
              <th scope="col">Next</th>
              <th scope="col">Then</th>
            </tr>
          </thead>
          <tbody>
            {rooms.data!.map((r) => {
              const ts = schedule.data!.filter((t) => t.room === r.id).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
              const label = (t: (typeof ts)[number] | undefined) =>
                t ? `${t.action === 'room_on' ? 'On' : 'Off'} at ${formatTime(t.at)}${t.source === 'hold' ? ' (hold)' : ''}` : 'None in the next 8 days';
              return (
                <tr key={r.id}>
                  <td>{r.name}</td>
                  <td>{label(ts[0])}</td>
                  <td>{ts[1] ? label(ts[1]) : '—'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <h3>Holds</h3>
      {holds.isPending ? (
        <Loading label="Loading holds" />
      ) : holds.error ? (
        <ErrorState error={holds.error} onRetry={() => holds.refetch()} />
      ) : holds.data.length === 0 ? (
        <p className="sub">No active or future holds.</p>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Wall</th>
              <th scope="col">Until</th>
              <th scope="col">By</th>
              <th scope="col">Reason</th>
              <th scope="col">Placed</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {holds.data.map((h) => (
              <tr key={h.id}>
                <td>{wallById.get(h.wall)?.name ?? <span className="mono">{h.wall}</span>}</td>
                <td title={formatFull(h.until)}>{formatTime(h.until)}</td>
                <td>
                  <span className="mono">{h.by.person ?? h.by.via}</span>
                  {h.by.person && h.by.via !== 'console' ? <span className="sub"> via {h.by.via}</span> : null}
                </td>
                <td>{h.reason}</td>
                <td>{formatTime(h.created_at)}</td>
                <td>
                  {canHold(allowed.data, idsFor(h.wall)) && (
                    <button type="button" className="btn" onClick={() => setEnding(h)}>
                      End hold
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {holdableWalls.length > 0 && (
        <CreateHold walls={holdableWalls} preset={presetWall} onDone={() => void qc.invalidateQueries({ queryKey: ['holds'] })} />
      )}
      {!allowed.isPending && holdableWalls.length === 0 && <p className="sub mt-4">Placing a hold needs the Room power role on the wall's room.</p>}

      {ending && (
        <EndHold
          hold={ending}
          wallName={wallById.get(ending.wall)?.name ?? ending.wall}
          onClose={() => setEnding(null)}
          onDone={() => {
            setEnding(null);
            void qc.invalidateQueries({ queryKey: ['holds'] });
            void qc.invalidateQueries({ queryKey: ['schedule'] });
          }}
        />
      )}
    </>
  );
}

function CreateHold({ walls, preset, onDone }: { walls: { id: string; name: string }[]; preset?: string; onDone: () => void }) {
  const [wall, setWall] = useState(walls.some((w) => w.id === preset) ? preset! : (walls[0]?.id ?? ''));
  const [until, setUntil] = useState(() => isoToLocalInput(new Date(Date.now() + 2 * 3600_000).toISOString()));
  const [reason, setReason] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const body = { wall, until: localInputToIso(until), reason: reason.trim() };
  const valid = HoldRequest.safeParse(body);
  const inPast = !!body.until && Date.parse(body.until) <= Date.now();
  const create = useMutation({
    mutationFn: () => post('/holds', HoldRequest.parse(body), Hold),
    onSuccess: (h) => {
      setDone(`Hold placed on ${walls.find((w) => w.id === h.wall)?.name ?? h.wall} until ${formatTime(h.until)}.`);
      setReason('');
      onDone();
    }
  });
  return (
    <section aria-labelledby="new-hold" className="card mt-6 max-w-xl">
      <h3 id="new-hold" className="!mt-0">
        Hold a wall on
      </h3>
      <p className="sub">The wall stays on until the time you choose, overriding scheduled off transitions. The hold ends by itself.</p>
      <form
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          setDone(null);
          if (valid.success && !inPast) create.mutate();
        }}
      >
        <div>
          <label className="label" htmlFor="hold-wall">
            Wall
          </label>
          <select id="hold-wall" className="field w-full" value={wall} onChange={(e) => setWall(e.target.value)}>
            {walls.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="hold-until">
            Until (local time)
          </label>
          <input id="hold-until" type="datetime-local" className="field" required value={until} onChange={(e) => setUntil(e.target.value)} aria-invalid={inPast || undefined} />
          {inPast && <p className="sub text-err m-0 mt-1">Choose a time in the future.</p>}
        </div>
        <div>
          <label className="label" htmlFor="hold-reason">
            Reason (required, kept in the audit log)
          </label>
          <input id="hold-reason" className="field w-full" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </div>
        {create.error && <ErrorState error={create.error} title="Hold not placed." />}
        <div aria-live="polite">{done && <p className="banner info m-0">{done}</p>}</div>
        <div>
          <button type="submit" className="btn primary" disabled={!valid.success || inPast || create.isPending}>
            {create.isPending ? 'Placing…' : 'Place hold'}
          </button>
        </div>
      </form>
    </section>
  );
}

function EndHold({ hold, wallName, onClose, onDone }: { hold: HoldT; wallName: string; onClose: () => void; onDone: () => void }) {
  const end = useMutation({ mutationFn: () => del(`/holds/${seg(hold.id)}`), onSuccess: onDone });
  return (
    <Modal title={`End the hold on ${wallName}`} onClose={onClose}>
      <p className="text-s">
        The hold placed by <span className="mono">{hold.by.person ?? hold.by.via}</span> ("{hold.reason}") would have kept {wallName} on until {formatTime(hold.until)}. Ending it
        returns the room to its authored schedule now: if the schedule says off, the room turns off at once.
      </p>
      {end.error && <p className="banner err" role="alert">{describeError(end.error)}</p>}
      <div className="flex gap-2 justify-end mt-4">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn danger" onClick={() => end.mutate()} disabled={end.isPending}>
          {end.isPending ? 'Ending…' : 'End hold'}
        </button>
      </div>
    </Modal>
  );
}
