import type { NodeState, OutputState, PanelState, StateSnapshot, WallPosition, WallSummary } from '@ove/facility-api';
import type { z } from 'zod';

type Output = z.infer<typeof OutputState>;
type NodeS = z.infer<typeof NodeState>;
type PanelS = z.infer<typeof PanelState>;
type Snapshot = z.infer<typeof StateSnapshot>;
type Summary = z.infer<typeof WallSummary>;
type Pos = z.infer<typeof WallPosition>;

/** Visual class of a wall cell. Every class also has a text label and a glyph: colour is never the only cue. */
export type CellTone = 'ok' | 'warn' | 'err' | 'off' | 'legacy' | 'empty' | 'unknown';

export interface PositionStatus {
  tone: CellTone;
  /** Short text inside the cell. */
  short: string;
  /** Sentence for the accessible name and the detail panel. */
  label: string;
  glyph: string;
}

const GLYPH: Record<CellTone, string> = { ok: '', warn: '!', err: '✕', off: '○', legacy: 'L', empty: '', unknown: '?' };
const st = (tone: CellTone, short: string, label: string): PositionStatus => ({ tone, short, label, glyph: GLYPH[tone] });

export interface PositionInputs {
  position: Pos;
  output?: Output | undefined;
  node?: NodeS | undefined;
  panel?: PanelS | undefined;
  /** True when a node is marked legacy in topology or state. */
  legacy?: boolean;
  /** Highest attention severity for any of the position's targets. */
  attention?: 'info' | 'warning' | 'error' | null;
}

/** Classifies a wall position, most serious first. */
export function positionStatus({ position, output, node, panel, legacy, attention }: PositionInputs): PositionStatus {
  if (!position.output && !position.panel) return st('empty', '', 'No output or panel at this position');
  if (node && !node.connected) return st('err', 'Offline', 'Node offline');
  if (panel && !panel.reachable) return st('err', 'Panel?', 'Panel unreachable');
  if (panel && (panel.power === 'off' || panel.power === 'standby')) return st('off', 'Off', `Panel ${panel.power}`);
  if (output && !output.enabled) return st('off', 'Disabled', 'Output disabled in the spec');
  const isLegacy = legacy || node?.legacy;
  if (output?.browser) {
    const b = output.browser;
    if (!b.running) return st('err', 'No browser', 'Browser not running');
    if (!b.loaded) return st('err', 'Not loaded', 'Page not loaded');
    if (!b.url_matches) return st('warn', 'URL', 'Page URL does not match the spec');
  } else if (isLegacy) {
    if (attention === 'error') return st('err', 'Attention', 'Legacy node, needs attention');
    return st('legacy', 'Legacy', 'Legacy node: limited diagnostics');
  }
  if (attention === 'error') return st('err', 'Attention', 'Needs attention');
  if (panel && (panel.power === 'warming' || panel.power === 'cooling')) return st('warn', titleCaseWord(panel.power), `Panel ${panel.power}`);
  if (attention === 'warning') return st('warn', 'Warning', 'Warning');
  if ((output?.browser?.crashes_24h ?? 0) > 0) return st('warn', 'Crashed', `Crashed ${output?.browser?.crashes_24h} times in 24 h`);
  if ((panel?.errors.length ?? 0) > 0) return st('warn', 'Panel error', 'Panel reports errors');
  if ((output?.drift.length ?? 0) + (node?.drift.length ?? 0) + (panel?.drift.length ?? 0) > 0) return st('warn', 'Drift', 'Drift from desired state');
  if (!output && position.output) return st('unknown', 'No data', 'No state reported yet');
  return st('ok', 'Loaded', 'Loaded');
}

const titleCaseWord = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const SEV_RANK = { info: 1, warning: 2, error: 3 } as const;

/** Highest attention severity among items whose target is one of `ids`. */
export function attentionFor(summary: Summary | undefined, ids: (string | null | undefined)[]): 'info' | 'warning' | 'error' | null {
  if (!summary) return null;
  const set = new Set(ids.filter(Boolean) as string[]);
  let best: 'info' | 'warning' | 'error' | null = null;
  for (const a of summary.attention) {
    if (!set.has(a.target)) continue;
    if (!best || SEV_RANK[a.severity] > SEV_RANK[best]) best = a.severity;
  }
  return best;
}

export type StateEvent =
  | { type: 'output'; data: Output }
  | { type: 'node'; data: NodeS }
  | { type: 'panel'; data: PanelS }
  | { type: 'bridge'; data: Snapshot['bridges'][number] }
  | { type: 'wall_summary'; data: Summary };

function upsert<T>(list: T[], item: T, key: (x: T) => string): T[] {
  const k = key(item);
  const i = list.findIndex((x) => key(x) === k);
  if (i === -1) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

/** Applies one state-stream event to a snapshot, returning a new snapshot. Older observations do not replace newer. */
export function applyStateEvent(s: Snapshot, e: StateEvent): Snapshot {
  const newer = <T extends { observed_at: string }>(list: T[], item: T, key: (x: T) => string) => {
    const cur = list.find((x) => key(x) === key(item));
    if (cur && Date.parse(cur.observed_at) > Date.parse(item.observed_at)) return list;
    return upsert(list, item, key);
  };
  switch (e.type) {
    case 'output':
      return { ...s, outputs: newer(s.outputs, e.data, (x) => x.output) };
    case 'node':
      return { ...s, nodes: newer(s.nodes, e.data, (x) => x.node) };
    case 'panel':
      return { ...s, panels: newer(s.panels, e.data, (x) => x.panel) };
    case 'bridge':
      return { ...s, bridges: newer(s.bridges, e.data, (x) => x.bridge) };
    case 'wall_summary':
      return { ...s, walls: newer(s.walls, e.data, (x) => x.wall) };
  }
}

export interface DriftRow {
  target: string;
  kind: 'output' | 'node' | 'panel';
  field: string;
  desired: unknown;
  observed: unknown;
  since: string;
  note: string | null;
}

/** One row per drift across the snapshot, oldest first. Panel manual changes carry their grace period. */
export function driftRows(s: Pick<Snapshot, 'outputs' | 'nodes' | 'panels'>): DriftRow[] {
  const rows: DriftRow[] = [];
  for (const o of s.outputs) for (const d of o.drift) rows.push({ target: o.output, kind: 'output', field: d.field, desired: d.desired, observed: d.observed, since: d.first_seen, note: null });
  for (const n of s.nodes) for (const d of n.drift) rows.push({ target: n.node, kind: 'node', field: d.field, desired: d.desired, observed: d.observed, since: d.first_seen, note: null });
  for (const p of s.panels)
    for (const d of p.drift)
      rows.push({
        target: p.panel,
        kind: 'panel',
        field: d.field,
        desired: d.desired,
        observed: d.observed,
        since: d.first_seen,
        note: p.manual_change ? (p.manual_change.grace_until ? `manual change, left alone until ${p.manual_change.grace_until}` : 'manual change') : null
      });
  return rows.sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

/** Parses a `c:r` key. */
export function parsePos(k: string | undefined | null): { c: number; r: number } | null {
  const m = /^(\d+):(\d+)$/.exec(k ?? '');
  if (!m) return null;
  return { c: Number(m[1]), r: Number(m[2]) };
}

/** Index of the next cell for arrow-key navigation in a cols × rows grid (row-major, 1-based positions). */
export function moveSelection(c: number, r: number, key: string, cols: number, rows: number): { c: number; r: number } | null {
  switch (key) {
    case 'ArrowLeft':
      return { c: Math.max(1, c - 1), r };
    case 'ArrowRight':
      return { c: Math.min(cols, c + 1), r };
    case 'ArrowUp':
      return { c, r: Math.max(1, r - 1) };
    case 'ArrowDown':
      return { c, r: Math.min(rows, r + 1) };
    case 'Home':
      return { c: 1, r };
    case 'End':
      return { c: cols, r };
    default:
      return null;
  }
}
