import { BridgeState, Frame, NodeState, Operation, OutputState, PanelState, type StateSnapshot, type Wall, WallSummary } from '@ove/facility-api';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router';
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react';
import type { z } from 'zod';

import { type OperationIntent, OperationDialog } from '~/components/OperationDialog';
import { Age, ErrorState, Loading, StaleBanner, StreamBadge } from '~/components/States';
import { allowedKinds, canHold, hasRole, type Kind } from '~/lib/access';
import { formatDuration, formatTime, num, oldest, show } from '~/lib/format';
import { useEventStream, useFrameWatch } from '~/lib/hooks';
import type { OperationDraft, OperationT } from '~/lib/operations';
import { allowedQuery, eventsPage, meQuery, frameImageUrl, framesQuery, operationQuery, panelQuery, roomQuery, stateQuery, wallQuery } from '~/lib/queries';
import { applyStateEvent, attentionFor, driftRows, moveSelection, parsePos, positionStatus, type StateEvent } from '~/lib/wall';

export const Route = createFileRoute('/_app/walls/$wallId')({
  validateSearch: (s: Record<string, unknown>): { pos?: string } => ({ pos: typeof s.pos === 'string' ? s.pos : undefined }),
  head: () => ({ meta: [{ title: 'Wall · OVE-HWM' }] }),
  component: WallPage
});

type Snapshot = z.infer<typeof StateSnapshot>;
type WallT = z.infer<typeof Wall>;
type FrameT = z.infer<typeof Frame>;

const STREAM_SCHEMAS = { output: OutputState, node: NodeState, panel: PanelState, bridge: BridgeState, wall_summary: WallSummary } as const;

function useWallState(wallId: string) {
  const qc = useQueryClient();
  const q = useQuery(stateQuery({ wall: wallId }));
  const key = stateQuery({ wall: wallId }).queryKey;
  const handlers = useMemo(() => {
    const h: Record<string, (d: unknown) => void> = {};
    for (const [type, schema] of Object.entries(STREAM_SCHEMAS)) {
      h[type] = (d) => {
        const parsed = schema.safeParse(d);
        if (!parsed.success) return;
        qc.setQueryData(key, (s) => (s ? applyStateEvent(s, { type, data: parsed.data } as StateEvent) : s));
      };
    }
    h.frame = (d) => {
      const parsed = Frame.safeParse(d);
      if (!parsed.success || parsed.data.wall !== wallId) return;
      qc.setQueryData(framesQuery(wallId).queryKey, (old) => (old ? { items: [...old.items.filter((f) => f.output !== parsed.data.output), parsed.data] } : old));
    };
    h.operation = (d) => {
      const parsed = Operation.safeParse(d);
      if (parsed.success) qc.setQueryData(operationQuery(parsed.data.id).queryKey, parsed.data);
    };
    return h;
  }, [qc, wallId]);
  const status = useEventStream(`/api/v1/state/stream?wall=${encodeURIComponent(wallId)}`, handlers, () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: framesQuery(wallId).queryKey });
  });
  return { ...q, streamStatus: status };
}

function WallPage() {
  const { wallId } = Route.useParams();
  const { pos } = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const wall = useQuery(wallQuery(wallId));
  const room = useQuery({ ...roomQuery(wall.data?.room ?? '-'), enabled: !!wall.data });
  const state = useWallState(wallId);
  const framesQ = useQuery(framesQuery(wallId));
  const frames = useMemo(() => new Map((framesQ.data?.items ?? []).map((f) => [f.output, f])), [framesQ.data]);
  const [showScreens, setShowScreens] = useState(true);
  const allowed = useQuery(allowedQuery({ wall: wallId }));
  const [intent, setIntent] = useState<OperationIntent | null>(null);
  const me = useQuery(meQuery);
  const isAdmin = hasRole(me.data, ['administrator']);

  if (wall.isPending) return <Loading label="Loading wall" rows={6} />;
  if (wall.error) return <ErrorState error={wall.error} onRetry={() => wall.refetch()} />;
  const w = wall.data;
  const roomName = room.data?.name ?? w.room;
  const ids = [w.id, w.room, room.data?.site];
  const roomKinds = allowedKinds(allowed.data, [w.room, room.data?.site]);
  const holdOk = canHold(allowed.data, ids);

  const firstProblem = state.data ? findFirstProblem(w, state.data) : null;
  const selected = parsePos(pos) ?? firstProblem ?? { c: 1, r: 1 };
  const select = (c: number, r: number) => void navigate({ search: { pos: `${c}:${r}` }, replace: true });

  const roomPower = (power: 'on' | 'off') =>
    setIntent({
      draft: { kind: 'room_power', targets: [w.room], params: { power } },
      title: `Turn ${roomName} ${power}`,
      confirmLabel: `Turn ${roomName} ${power}`,
      danger: power === 'off',
      describe: (p) =>
        power === 'off' ? (
          <p className="m-0">
            <strong>{roomName}</strong> goes dark: {p.affects.outputs.length} output{p.affects.outputs.length === 1 ? '' : 's'} and {p.affects.panels.length} panel
            {p.affects.panels.length === 1 ? '' : 's'} on {p.affects.walls.length} wall{p.affects.walls.length === 1 ? '' : 's'} turn off. A session may be running in Vizzy; this
            console cannot see it. The room stays off until the next scheduled transition or until it is turned on.
          </p>
        ) : (
          <p className="m-0">
            <strong>{roomName}</strong> turns on: {p.affects.panels.length} panel{p.affects.panels.length === 1 ? '' : 's'} power up and {p.affects.outputs.length} output
            {p.affects.outputs.length === 1 ? '' : 's'} load their pages.
          </p>
        )
    });

  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h2 className="m-0">{w.name}</h2>
        <StreamBadge status={state.streamStatus} />
      </div>
      <p className="sub">
        <Link to="/">Sites and rooms</Link> · {roomName} · {w.cols} × {w.rows} · {w.screen_px.w} × {w.screen_px.h} per screen
      </p>
      {(roomKinds.has('room_power') || holdOk || isAdmin) && (
        <div className="flex flex-wrap gap-2 my-4" role="group" aria-label="Room actions">
          {roomKinds.has('room_power') && (
            <>
              <button type="button" className="btn" onClick={() => roomPower('off')}>
                Turn room off
              </button>
              <button type="button" className="btn" onClick={() => roomPower('on')}>
                Turn room on
              </button>
            </>
          )}
          {holdOk && (
            <Link to="/schedule" search={{ wall: w.id }} className="btn">
              Hold on…
            </Link>
          )}
          {isAdmin && (
            <Link to="/walls/$wallId/setup" params={{ wallId: w.id }} className="btn">
              Set up screen positions
            </Link>
          )}
        </div>
      )}
      {state.data && <StaleBanner at={state.data.walls.find((s) => s.wall === w.id)?.observed_at} what="Wall state" />}
      <div className="grid gap-8 mt-4 grid-cols-1 xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0">
          {state.isPending ? (
            <Loading label="Loading wall state" rows={4} />
          ) : state.error && !state.data ? (
            <ErrorState error={state.error} onRetry={() => state.refetch()} />
          ) : (
            <>
              {state.error && <ErrorState error={state.error} title="Could not refresh; showing the last state." onRetry={() => state.refetch()} />}
              <label className="inline-flex items-center gap-2 text-s mb-2">
                <input type="checkbox" checked={showScreens} onChange={(e) => setShowScreens(e.target.checked)} /> Show what each screen shows
              </label>
              <WallGrid wall={w} state={state.data!} selected={selected} onSelect={select} frames={showScreens ? frames : null} />
              <Legend />
              <div className="note">
                Screens are live frames from the nodes: a new picture when a screen changes, a confirmation at least every 30 s while it does not. Greyed screens have not been confirmed recently or their node is not connected.
              </div>
              <DriftTable state={state.data!} />
            </>
          )}
        </div>
        <PositionDetail
          wall={w}
          frames={frames}
          state={state.data}
          selected={selected}
          kindsFor={(targetIds) => allowedKinds(allowed.data, [...targetIds, ...ids])}
          allowedPending={allowed.isPending}
          onAction={setIntent}
        />
      </div>
      {intent && <OperationDialog intent={intent} onClose={() => setIntent(null)} />}
    </>
  );
}

function lookup(state: Snapshot | undefined, p: WallT['positions'][number] | undefined) {
  if (!p || !state) return { output: undefined, node: undefined, panel: undefined };
  return {
    output: p.output ? state.outputs.find((o) => o.output === p.output) : undefined,
    node: p.node ? state.nodes.find((n) => n.node === p.node) : undefined,
    panel: p.panel ? state.panels.find((x) => x.panel === p.panel) : undefined
  };
}

function statusOf(w: WallT, state: Snapshot | undefined, p: WallT['positions'][number]) {
  const l = lookup(state, p);
  const summary = state?.walls.find((s) => s.wall === w.id);
  return positionStatus({ position: p, ...l, attention: attentionFor(summary, [p.output, p.node, p.panel]) });
}

function findFirstProblem(w: WallT, state: Snapshot) {
  for (const p of [...w.positions].sort((a, b) => a.r - b.r || a.c - b.c)) {
    const s = statusOf(w, state, p);
    if (s.tone === 'err' || s.tone === 'warn') return { c: p.c, r: p.r };
  }
  return null;
}

function WallGrid({ wall, state, selected, onSelect, frames }: { wall: WallT; state: Snapshot; selected: { c: number; r: number }; onSelect: (c: number, r: number) => void; frames: Map<string, FrameT> | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const byKey = new Map(wall.positions.map((p) => [`${p.c}:${p.r}`, p]));
  const onKey = (e: KeyboardEvent) => {
    const next = moveSelection(selected.c, selected.r, e.key, wall.cols, wall.rows);
    if (!next) return;
    e.preventDefault();
    onSelect(next.c, next.r);
    requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>(`[data-pos="${next.c}:${next.r}"]`)?.focus());
  };
  const cells = [];
  for (let r = 1; r <= wall.rows; r++) {
    for (let c = 1; c <= wall.cols; c++) {
      const p = byKey.get(`${c}:${r}`);
      const isSel = selected.c === c && selected.r === r;
      if (!p) {
        cells.push(
          <button key={`${c}:${r}`} type="button" data-pos={`${c}:${r}`} className="cell empty" aria-pressed={isSel} tabIndex={isSel ? 0 : -1} aria-label={`Column ${c}, row ${r}: no position`} onClick={() => onSelect(c, r)}>
            {c},{r}
          </button>
        );
        continue;
      }
      const s = statusOf(wall, state, p);
      const f = p.output ? frames?.get(p.output) : undefined;
      cells.push(
        <button
          key={`${c}:${r}`}
          type="button"
          data-pos={`${c}:${r}`}
          className={`cell ${s.tone}${f ? ' has-frame' : ''}${f?.stale ? ' frame-stale' : ''}`}
          aria-pressed={isSel}
          tabIndex={isSel ? 0 : -1}
          aria-label={`Column ${c}, row ${r}: ${s.label}`}
          title={`${c},${r} · ${s.label}`}
          onClick={() => onSelect(c, r)}
        >
          {f && <img className="frame-img" src={frameImageUrl(f.output, f.version)} alt="" draggable={false} />}
          <span aria-hidden="true" className={f ? 'frame-label' : undefined}>
            {c},{r}
            {s.tone !== 'ok' && s.short ? (
              <>
                <br />
                {s.glyph} {s.short}
              </>
            ) : null}
          </span>
        </button>
      );
    }
  }
  return (
    <div
      ref={ref}
      role="group"
      aria-label={`Wall positions, ${wall.cols} columns by ${wall.rows} rows. Use arrow keys to move.`}
      className="grid gap-[3px]"
      style={{ gridTemplateColumns: `repeat(${wall.cols}, minmax(0, 1fr))` }}
      onKeyDown={onKey}
    >
      {cells}
    </div>
  );
}

/** The selected screen: full size while this panel is open (it holds a watch lease), the preview until that arrives. */
function FrameView({ frame }: { frame: FrameT }) {
  const watch = useFrameWatch(frame.output);
  const full = frame.full;
  const src = full ? frameImageUrl(frame.output, full.version, 'full') : frameImageUrl(frame.output, frame.version);
  const size = full
    ? `full size ${full.width} × ${full.height}`
    : watch === 'limit'
      ? 'preview: the most screens that can be watched at full size already are'
      : watch === 'error'
        ? 'preview: full size unavailable'
        : watch === 'watching'
          ? 'preview, full size on its way'
          : 'preview';
  return (
    <figure className="m-0 mt-3">
      <img className={`w-full rounded-[2px] border border-[var(--line)]${frame.stale ? ' frame-stale' : ''}`} src={src} alt={`What ${frame.output} shows`} style={{ aspectRatio: '16 / 9', objectFit: 'contain', background: '#000' }} />
      <figcaption className="text-s text-[var(--text-2)] mt-1">
        Taken {formatTime(full?.taken_at ?? frame.taken_at)} · checked <Age at={frame.checked_at} /> · {size}
        {frame.stale ? ' · stale: not confirmed recently or node not connected' : ''}
      </figcaption>
    </figure>
  );
}

function Legend() {
  const items: [string, string, string][] = [
    ['err', '✕', 'Not loaded, offline or unreachable'],
    ['warn', '!', 'Warning, crashes, drift or warming'],
    ['off', '○', 'Off or disabled'],
    ['legacy', 'L', 'Legacy node'],
    ['ok', '', 'Loaded']
  ];
  return (
    <ul className="list-none p-0 mt-3 flex flex-wrap gap-4 sub" aria-label="Legend">
      {items.map(([tone, g, text]) => (
        <li key={tone} className="flex items-center gap-1.5">
          <span className={`cell ${tone} !w-7 !aspect-video !cursor-default`} aria-hidden="true">
            {g}
          </span>
          {text}
        </li>
      ))}
    </ul>
  );
}

function DriftTable({ state }: { state: Snapshot }) {
  const rows = driftRows(state);
  return (
    <>
      <h3>Nodes, outputs and panels with drift</h3>
      {rows.length === 0 ? (
        <p className="sub">No drift: everything matches the desired state.</p>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th scope="col">Target</th>
              <th scope="col">Field</th>
              <th scope="col">Desired</th>
              <th scope="col">Observed</th>
              <th scope="col">Since</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={`${d.target}-${d.field}`}>
                <td className="mono">{d.target}</td>
                <td>{d.field}</td>
                <td>{show(d.desired)}</td>
                <td>{show(d.observed)}</td>
                <td>
                  {formatTime(d.since)}
                  {d.note ? <span className="sub"> · {d.note.replace(/until (\S+)$/, (_, t: string) => `until ${formatTime(t)}`)}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function PositionDetail({
  wall,
  frames,
  state,
  selected,
  kindsFor,
  allowedPending,
  onAction
}: {
  wall: WallT;
  frames: Map<string, FrameT>;
  state: Snapshot | undefined;
  selected: { c: number; r: number };
  kindsFor: (ids: (string | null | undefined)[]) => Set<Kind>;
  allowedPending: boolean;
  onAction: (i: OperationIntent) => void;
}) {
  const p = wall.positions.find((x) => x.c === selected.c && x.r === selected.r);
  const { output, node, panel } = lookup(state, p);
  const panelInfo = useQuery({ ...panelQuery(p?.panel ?? '-'), enabled: !!p?.panel });
  const events = useQuery({
    ...eventsPage({ wall: wall.id, positions: `${selected.c}:${selected.r}`, limit: 8 }, null),
    enabled: !!p,
    refetchInterval: 15_000
  });
  const [input, setInput] = useState('');

  if (!p) {
    return (
      <aside className="card self-start" aria-label="Position detail">
        <h3 className="!mt-0">
          Column {selected.c}, row {selected.r}
        </h3>
        <p className="sub">No output or panel is placed here.</p>
      </aside>
    );
  }

  const s = statusOf(wall, state, p);
  const legacy = node?.legacy ?? false;
  const kinds = kindsFor([p.output, p.node, p.panel]);
  const outKinds = kindsFor([p.output, p.node]);
  const nodeKinds = kindsFor([p.node]);
  const panelKinds = kindsFor([p.panel]);
  const at = oldest([output?.observed_at, node?.observed_at, panel?.observed_at]);
  const where = `column ${p.c}, row ${p.r}`;
  const b = output?.browser;
  const tempWarn = panelInfo.data?.temp_warn_c ?? null;
  const tempMax = panelInfo.data?.temp_max_c ?? null;
  const panelHot = panel?.temp_c != null && tempWarn != null && panel.temp_c >= tempWarn;

  const act = (draft: OperationDraft, title: string, confirmLabel: string, describe: (op: OperationT) => ReactNode, danger = false) =>
    onAction({ draft, title, confirmLabel, describe, danger });

  const nodeScreens = (op: OperationT) => `${op.affects.outputs.length} screen${op.affects.outputs.length === 1 ? '' : 's'}`;

  return (
    <aside className="card self-start" aria-label="Position detail">
      <h3 className="!mt-0">
        Column {p.c}, row {p.r}
      </h3>
      <p className={`m-0 text-s ${s.tone === 'err' ? 'text-err' : s.tone === 'warn' ? 'text-warn' : ''}`}>
        {s.glyph && <span aria-hidden="true">{s.glyph} </span>}
        {s.label}
      </p>
      {p.output && frames.get(p.output) && <FrameView frame={frames.get(p.output)!} />}
      {legacy && <div className="banner warn">Legacy node: limited diagnostics. No crash or console data from this node.</div>}
      {b && !b.loaded && <div className="banner err">Page not loaded{b.last_error ? `: ${b.last_error}` : '.'}</div>}
      {panelHot && (
        <div className="banner warn">
          Panel at {num(panel?.temp_c, ' °C')}, warning at {num(tempWarn, ' °C')}
          {tempMax != null ? `, limit ${num(tempMax, ' °C')}` : ''}.
        </div>
      )}
      <dl className="dl">
        <dt>Output</dt>
        <dd className="mono">{p.output ?? '—'}</dd>
        <dt>Browser</dt>
        <dd>
          {!output
            ? 'No state reported'
            : !b
              ? 'Unknown (legacy node)'
              : `${b.running ? 'Running' : 'Not running'}, ${b.loaded ? 'page loaded' : 'page not loaded'}${b.loaded ? (b.url_matches ? ', URL matches spec' : ', URL does not match spec') : ''}`}
          {output && !output.enabled ? ' · output disabled' : ''}
        </dd>
        <dt>Crashes, 24 h</dt>
        <dd>
          {b ? b.crashes_24h : '—'}
          {b?.last_crash_at ? <span className="sub"> · last {formatTime(b.last_crash_at)}</span> : null}
        </dd>
        <dt>Node</dt>
        <dd className="mono">
          {p.node ?? '—'}
          {p.connector ? ` · ${p.connector}` : ''}
        </dd>
        <dt>Node state</dt>
        <dd>
          {!node ? (
            'No state reported'
          ) : (
            <>
              {node.connected ? 'Connected' : <span className="text-err">✕ Offline, last seen {formatTime(node.last_seen)}</span>}
              {node.image_version ? ` · image ${node.image_version}` : ''}
              {node.spec ? ` · spec ${node.spec.observed_generation ?? '?'} of ${node.spec.desired_generation}${node.spec.stale ? ' (stale)' : ''}` : ''}
              {node.uptime_s != null ? ` · up ${formatDuration(node.uptime_s)}` : ''}
            </>
          )}
        </dd>
        {node && (
          <>
            <dt>Node load</dt>
            <dd>
              CPU {num(node.cpu_pct, ' %')} · memory {num(node.mem_pct, ' %')} · disk free {num(node.disk_free_pct, ' %')}
              {node.clock_offset_ms != null && Math.abs(node.clock_offset_ms) > 500 ? ` · clock off by ${num(node.clock_offset_ms, ' ms')}` : ''}
            </dd>
            <dt>Node temp</dt>
            <dd>{num(node.temp_c, ' °C')}</dd>
          </>
        )}
        <dt>Panel</dt>
        <dd>
          <span className="mono">{p.panel ?? '—'}</span>
          {p.panel_model ? ` · ${p.panel_model}` : ''}
          {panel ? ` · ${panel.reachable ? panel.power : 'unreachable'}${panel.input ? ` · ${panel.input}` : ''}` : p.panel ? ' · no state' : ''}
        </dd>
        {panel && (
          <>
            <dt>Panel temp</dt>
            <dd className={panelHot ? 'text-warn' : undefined}>
              {num(panel.temp_c, ' °C')}
              {tempWarn != null && <span className="sub"> · warn {num(tempWarn, ' °C')}</span>}
            </dd>
            {panel.errors.length > 0 && (
              <>
                <dt>Panel errors</dt>
                <dd>{panel.errors.join('; ')}</dd>
              </>
            )}
            {panel.manual_change && (
              <>
                <dt>Manual change</dt>
                <dd>
                  Since {formatTime(panel.manual_change.since)}
                  {panel.manual_change.grace_until ? `, left alone until ${formatTime(panel.manual_change.grace_until)}` : ''}
                </dd>
              </>
            )}
          </>
        )}
        <dt>Annotations</dt>
        <dd>
          {output && Object.keys(output.annotations).length > 0 ? (
            <ul className="m-0 p-0 list-none sub">
              {Object.entries(output.annotations).map(([k, fields]) => (
                <li key={k}>
                  <span className="mono">{k}</span>: {Object.entries(fields).map(([f, v]) => `${f} ${v}`).join(' · ')}
                </li>
              ))}
            </ul>
          ) : (
            <span className="sub">None</span>
          )}
        </dd>
        <dt>Observed</dt>
        <dd>
          <Age at={at} />
        </dd>
      </dl>

      {allowedPending ? (
        <p className="sub">Loading your actions…</p>
      ) : kinds.size === 0 ? (
        <p className="sub">You may view this position. You hold no grant for actions on it.</p>
      ) : (
        <div className="flex flex-wrap gap-2" role="group" aria-label={`Actions for ${where}`}>
          {p.output && outKinds.has('restart_output') && (
            <button
              type="button"
              className="btn primary"
              onClick={() =>
                act({ kind: 'restart_output', targets: [p.output!], params: {} }, `Restart the browser at ${where}`, 'Restart', (op) => (
                  <p className="m-0">This screen goes dark for a few seconds while its browser restarts. {op.affects.outputs.length > 1 ? `${nodeScreens(op)} are affected.` : ''}</p>
                ))
              }
            >
              Restart this screen's browser
            </button>
          )}
          {p.output && outKinds.has('reload_output') && (
            <button
              type="button"
              className="btn"
              onClick={() => act({ kind: 'reload_output', targets: [p.output!], params: {} }, `Reload the page at ${where}`, 'Reload', () => <p className="m-0">Only this screen reloads its page.</p>)}
            >
              Reload page
            </button>
          )}
          {p.output && outKinds.has('identify') && (
            <button
              type="button"
              className="btn"
              onClick={() =>
                act({ kind: 'identify', targets: [p.output!], params: { seconds: 30 } }, `Identify ${where}`, 'Identify', () => <p className="m-0">Shows the position number on this screen for 30 s.</p>)
              }
            >
              Identify
            </button>
          )}
          {p.output && outKinds.has('capture') && (
            <button
              type="button"
              className="btn"
              onClick={() =>
                act({ kind: 'capture', targets: [p.output!], params: { max_w: 480, max_h: 270 } }, `Capture ${where}`, 'Capture', () => (
                  <p className="m-0">Takes a 480 × 270 picture of what this output shows. Nothing changes on the screen.</p>
                ))
              }
            >
              Capture
            </button>
          )}
          {p.node && nodeKinds.has('reboot') && (
            <button
              type="button"
              className="btn"
              onClick={() =>
                act(
                  { kind: 'reboot', targets: [p.node!], params: {} },
                  `Reboot ${p.node}`,
                  'Reboot node',
                  (op) => <p className="m-0">Every screen on {p.node} goes dark while it reboots ({nodeScreens(op)}).</p>,
                  true
                )
              }
            >
              Reboot node
            </button>
          )}
          {p.node && nodeKinds.has('wake') && node && !node.connected && (
            <button
              type="button"
              className="btn"
              onClick={() => act({ kind: 'wake', targets: [p.node!], params: {} }, `Wake ${p.node}`, 'Wake node', (op) => <p className="m-0">Sends Wake-on-LAN to {p.node}. {nodeScreens(op)} come back when it starts.</p>)}
            >
              Wake node
            </button>
          )}
          {p.panel && panelKinds.has('panel_power') && (
            <>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  act({ kind: 'panel_power', targets: [p.panel!], params: { power: 'off' } }, `Turn panel ${p.panel} off`, 'Turn panel off', () => <p className="m-0">This panel goes dark. The node keeps running.</p>, true)
                }
              >
                Panel off
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => act({ kind: 'panel_power', targets: [p.panel!], params: { power: 'on' } }, `Turn panel ${p.panel} on`, 'Turn panel on', () => <p className="m-0">This panel powers on.</p>)}
              >
                Panel on
              </button>
            </>
          )}
          {p.node && nodeKinds.has('diagnostics_bundle') && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                const to = new Date();
                const from = new Date(to.getTime() - 3600_000);
                act(
                  { kind: 'diagnostics_bundle', targets: [p.node!], params: { from: from.toISOString(), to: to.toISOString() } },
                  `Diagnostics bundle for ${p.node}`,
                  'Collect bundle',
                  () => <p className="m-0">Collects the last hour of logs and state from {p.node}. Nothing changes on the screens.</p>
                );
              }}
            >
              Diagnostics bundle
            </button>
          )}
        </div>
      )}
      {p.panel && panelKinds.has('panel_input') && (panelInfo.data?.inputs.length ?? 0) > 0 && (
        <form
          className="flex gap-2 items-end mt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!input) return;
            act({ kind: 'panel_input', targets: [p.panel!], params: { input } }, `Switch panel ${p.panel} to ${input}`, 'Switch input', () => (
              <p className="m-0">This panel switches to {input}. If that input has no signal, the screen shows nothing.</p>
            ));
          }}
        >
          <div>
            <label className="label" htmlFor="panel-input">
              Panel input
            </label>
            <select id="panel-input" className="field" value={input} onChange={(e) => setInput(e.target.value)}>
              <option value="">Choose…</option>
              {panelInfo.data?.inputs.map((i) => (
                <option key={i} value={i}>
                  {i}
                  {panel?.input === i ? ' (current)' : ''}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" className="btn" disabled={!input}>
            Switch input
          </button>
        </form>
      )}

      <h3>Recent events</h3>
      {events.isPending ? (
        <Loading rows={2} label="Loading events" />
      ) : events.error ? (
        <ErrorState error={events.error} onRetry={() => events.refetch()} />
      ) : events.data.items.length === 0 ? (
        <p className="sub">No events for this position.</p>
      ) : (
        <table className="tbl">
          <caption className="sr-only">Recent events at {where}</caption>
          <tbody>
            {events.data.items.map((e) => (
              <tr key={e.id}>
                <td className="mono whitespace-nowrap">{formatTime(e.time, new Date(), true)}</td>
                <td className={`lvl-${e.level}`}>
                  {e.source}
                  <span className="sr-only">, {e.level}</span>
                </td>
                <td>{e.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="text-s">
        <Link to="/events" search={{ wall: wall.id, positions: `${p.c}:${p.r}` }}>
          All events for this position
        </Link>
      </p>
    </aside>
  );
}

