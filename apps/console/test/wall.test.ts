import { describe, expect, test } from 'bun:test';

import { applyStateEvent, attentionFor, driftRows, moveSelection, parsePos, positionStatus } from '../src/lib/wall';

const T = '2026-12-17T14:00:00Z';
const pos = { c: 4, r: 2, output: 'obs-node-05/DP-4', node: 'obs-node-05', connector: 'DP-4', panel: 'panel-obs-4-2', panel_model: 'NEC' };
const browser = { running: true, loaded: true, url_matches: true, last_error: null, crashes_24h: 0, last_crash_at: null };
const output = (o: Partial<{ browser: typeof browser | null; enabled: boolean; drift: never[] }> = {}) => ({
  output: pos.output, wall: 'observatory', c: 4, r: 2, enabled: true, browser, annotations: {}, drift: [], observed_at: T, ...o
});
const node = (o: Partial<{ connected: boolean; legacy: boolean }> = {}) => ({
  node: pos.node, connected: true, last_seen: T, legacy: false, image_version: '2026.12.1', spec: null,
  uptime_s: 1, cpu_pct: 1, mem_pct: 1, temp_c: 50, disk_free_pct: 50, clock_offset_ms: 0, drift: [], observed_at: T, ...o
});
const panel = (o: Partial<{ reachable: boolean; power: 'on' | 'off' | 'standby' | 'warming' | 'cooling' | 'unknown'; errors: string[] }> = {}) => ({
  panel: pos.panel, reachable: true, power: 'on' as const, input: 'DisplayPort 1', temp_c: 40, errors: [], manual_change: null, drift: [], observed_at: T, ...o
});

describe('positionStatus', () => {
  test('healthy position is ok and labelled', () => {
    const s = positionStatus({ position: pos, output: output(), node: node(), panel: panel() });
    expect(s.tone).toBe('ok');
    expect(s.label).toBe('Loaded');
  });
  test('every non-ok tone has text and a glyph, not colour only', () => {
    const cases = [
      positionStatus({ position: pos, output: output(), node: node({ connected: false }), panel: panel() }),
      positionStatus({ position: pos, output: output({ browser: { ...browser, loaded: false } }), node: node(), panel: panel() }),
      positionStatus({ position: pos, output: output(), node: node(), panel: panel({ power: 'off' }) }),
      positionStatus({ position: pos, output: output({ browser: null }), node: node({ legacy: true }), panel: panel() }),
      positionStatus({ position: pos, output: output(), node: node(), panel: panel(), attention: 'warning' })
    ];
    expect(cases.map((c) => c.tone)).toEqual(['err', 'err', 'off', 'legacy', 'warn']);
    for (const c of cases) {
      expect(c.short.length).toBeGreaterThan(0);
      expect(c.glyph.length).toBeGreaterThan(0);
    }
  });
  test('legacy node says limited diagnostics', () => {
    expect(positionStatus({ position: pos, output: output({ browser: null }), node: node({ legacy: true }) }).label).toBe('Legacy node: limited diagnostics');
  });
  test('offline node outranks everything else', () => {
    expect(positionStatus({ position: pos, output: output({ browser: { ...browser, loaded: false } }), node: node({ connected: false }), panel: panel({ power: 'off' }) }).label).toBe('Node offline');
  });
  test('empty position and missing state', () => {
    expect(positionStatus({ position: { ...pos, output: null, panel: null } }).tone).toBe('empty');
    expect(positionStatus({ position: pos }).tone).toBe('unknown');
  });
});

describe('attentionFor', () => {
  const summary = {
    wall: 'observatory', outputs_total: 64, outputs_ok: 62, observed_at: T,
    attention: [
      { severity: 'warning' as const, target: 'panel-obs-4-2', text_key: 'panel_warm', since: T },
      { severity: 'error' as const, target: 'obs-node-05/DP-4', text_key: 'crash_loop', since: T }
    ]
  };
  test('returns the highest severity among the given targets', () => {
    expect(attentionFor(summary, ['panel-obs-4-2'])).toBe('warning');
    expect(attentionFor(summary, ['panel-obs-4-2', 'obs-node-05/DP-4'])).toBe('error');
    expect(attentionFor(summary, ['other', null])).toBeNull();
    expect(attentionFor(undefined, ['x'])).toBeNull();
  });
});

describe('applyStateEvent', () => {
  const snap = { outputs: [output()], nodes: [node()], panels: [panel()], bridges: [], walls: [] };
  test('replaces by key with a newer observation', () => {
    const later = { ...output({ browser: { ...browser, loaded: false } }), observed_at: '2026-12-17T14:00:05Z' };
    const next = applyStateEvent(snap, { type: 'output', data: later });
    expect(next.outputs).toHaveLength(1);
    expect(next.outputs[0]!.browser!.loaded).toBe(false);
    expect(snap.outputs[0]!.browser!.loaded).toBe(true);
  });
  test('ignores an older observation', () => {
    const older = { ...node({ connected: false }), observed_at: '2026-12-17T13:59:00Z' };
    expect(applyStateEvent(snap, { type: 'node', data: older }).nodes[0]!.connected).toBe(true);
  });
  test('appends unknown keys', () => {
    const b = { bridge: 'obs-bridge-a', connected: true, version: '1', uptime_s: 1, wan_ok: true, buffer_bytes: 0, observed_at: T };
    expect(applyStateEvent(snap, { type: 'bridge', data: b }).bridges).toHaveLength(1);
  });
});

describe('driftRows', () => {
  test('lists drift oldest first with manual-change notes', () => {
    const d = (field: string, first_seen: string) => ({ field, desired: 'a', observed: 'b', first_seen, last_seen: T });
    const rows = driftRows({
      outputs: [],
      nodes: [{ ...node(), drift: [d('image', '2026-12-14T10:00:00Z')] }],
      panels: [{ ...panel(), drift: [d('input', '2026-12-17T14:10:00Z')], manual_change: { since: T, grace_until: '2026-12-17T18:10:00Z' } }]
    });
    expect(rows.map((r) => r.field)).toEqual(['image', 'input']);
    expect(rows[1]!.note).toContain('left alone until');
  });
});

describe('grid helpers', () => {
  test('parsePos', () => {
    expect(parsePos('4:2')).toEqual({ c: 4, r: 2 });
    expect(parsePos('4,2')).toBeNull();
    expect(parsePos(undefined)).toBeNull();
  });
  test('moveSelection clamps to the grid', () => {
    expect(moveSelection(1, 1, 'ArrowLeft', 16, 4)).toEqual({ c: 1, r: 1 });
    expect(moveSelection(16, 4, 'ArrowDown', 16, 4)).toEqual({ c: 16, r: 4 });
    expect(moveSelection(3, 2, 'ArrowRight', 16, 4)).toEqual({ c: 4, r: 2 });
    expect(moveSelection(3, 2, 'End', 16, 4)).toEqual({ c: 16, r: 2 });
    expect(moveSelection(3, 2, 'a', 16, 4)).toBeNull();
  });
});
