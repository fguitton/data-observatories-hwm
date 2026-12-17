import { describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoomFile } from '@ove/spec-schema';
import { directorySource, loadDesiredState } from '../src/desired/loader';
import { applyHolds, authoredTransitions, parseIsoDuration, zonedToUtc } from '../src/desired/schedule';

const EXAMPLE = join(import.meta.dir, '../../../docs/spec/examples/desired-state');
const hex = (c: string) => `sha256:${c.repeat(64)}`;

/** A copy of the spec's example with real-looking fingerprints in place of its placeholders. */
function exampleCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hwm-desired-'));
  cpSync(EXAMPLE, dir, { recursive: true });
  const fix = (file: string, pairs: [string, string][]) => {
    let s = readFileSync(join(dir, file), 'utf8');
    for (const [a, b] of pairs) s = s.replace(a, b);
    writeFileSync(join(dir, file), s);
  };
  fix('sites/observatory-site.yaml', [['sha256:3f1c…', hex('a')], ['sha256:9ab2…', hex('b')]]);
  fix('nodes/obs-node-01.yaml', [['sha256:c0de…', hex('c')]]);
  // the example shows one node file only; keep the positions that node drives
  fix('walls/observatory.yaml', [['  "5:1": obs-node-02/DP-1\n', '']]);
  return dir;
}

describe('desired-state loader', () => {
  test("the spec's example is refused while it holds placeholder fingerprints", async () => {
    const r = await loadDesiredState(directorySource(EXAMPLE));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.map((i) => `${i.file}#${i.path}`).sort()).toEqual([
      'nodes/obs-node-01.yaml#fingerprint',
      'sites/observatory-site.yaml#bridges.0.fingerprint',
      'sites/observatory-site.yaml#bridges.1.fingerprint',
    ]);
  });

  test('the example loads once the fingerprints are real', async () => {
    const dir = exampleCopy();
    try {
      const r = await loadDesiredState(directorySource(dir));
      if (!r.ok) throw new Error(JSON.stringify(r.issues));
      expect(r.state.rooms.map((x) => x.id)).toEqual(['observatory-room']);
      expect(r.state.nodes.map((x) => x.id)).toEqual(['obs-node-01']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cross-checks catch a duplicated fingerprint', async () => {
    const dir = exampleCopy();
    try {
      const node = join(dir, 'nodes/obs-node-01.yaml');
      writeFileSync(node, readFileSync(node, 'utf8').replace(hex('c'), hex('a')));
      const r = await loadDesiredState(directorySource(dir));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issues.some((i) => /fingerprint also enrolled/.test(i.message))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cross-checks catch a reference to a wall that does not exist', async () => {
    const dir = exampleCopy();
    try {
      const room = join(dir, 'rooms/observatory-room.yaml');
      writeFileSync(room, readFileSync(room, 'utf8').replace('walls: [observatory]', 'walls: [nowhere]'));
      const r = await loadDesiredState(directorySource(dir));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issues.some((i) => i.message.includes('nowhere'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const room = (tz = 'Europe/London'): RoomFile =>
  ({
    id: 'r',
    site: 's',
    name: 'R',
    walls: [],
    manual_change_grace: 'PT4H',
    schedule: { timezone: tz, weekly: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], on: '08:30', off: '18:00' }] },
    sequences: { room_on: { wake_stagger_s: 0, wait_supervisors_s: 0, panel_stagger_s: 0 }, room_off: { blank_first: false, panel_stagger_s: 0 } },
    panels: [],
  }) as unknown as RoomFile;

describe('schedule', () => {
  test('local times follow the time zone across the spring DST change', () => {
    // Europe/London moves to BST on Sunday 29 March 2026
    const t = authoredTransitions(room(), new Date('2026-03-28T00:00:00Z'), new Date('2026-03-30T00:00:00Z'));
    expect(t.map((x) => `${x.action} ${x.at}`)).toEqual([
      'room_on 2026-03-28T08:30:00.000Z',
      'room_off 2026-03-28T18:00:00.000Z',
      'room_on 2026-03-29T07:30:00.000Z',
      'room_off 2026-03-29T17:00:00.000Z',
    ]);
  });

  test('local times follow the time zone across the autumn DST change', () => {
    // and back to GMT on Sunday 25 October 2026
    const t = authoredTransitions(room(), new Date('2026-10-24T00:00:00Z'), new Date('2026-10-26T00:00:00Z'));
    expect(t.map((x) => x.at)).toEqual(['2026-10-24T07:30:00.000Z', '2026-10-24T17:00:00.000Z', '2026-10-25T08:30:00.000Z', '2026-10-25T18:00:00.000Z']);
  });

  test('only the listed days are scheduled', () => {
    const r = room('America/New_York');
    r.schedule.weekly = [{ days: ['mon'], on: '09:00', off: '17:00' }];
    // Monday 14 December 2026 in New York is UTC-5
    const t = authoredTransitions(r, new Date('2026-12-13T00:00:00Z'), new Date('2026-12-20T00:00:00Z'));
    expect(t.map((x) => x.at)).toEqual(['2026-12-14T14:00:00.000Z', '2026-12-14T22:00:00.000Z']);
  });

  test('zonedToUtc resolves wall-clock times either side of a change', () => {
    expect(zonedToUtc('Europe/London', 2026, 3, 28, 12, 0).toISOString()).toBe('2026-03-28T12:00:00.000Z');
    expect(zonedToUtc('Europe/London', 2026, 3, 30, 12, 0).toISOString()).toBe('2026-03-30T11:00:00.000Z');
  });

  test('a hold moves room_off to its end and leaves room_on alone', () => {
    const from = new Date('2026-12-14T00:00:00Z');
    const to = new Date('2026-12-16T00:00:00Z');
    const base = authoredTransitions(room(), from, to);
    const held = applyHolds(base, [{ wall: 'w', room: 'r', created_at: '2026-12-14T12:00:00Z', until: '2026-12-14T21:00:00Z' }], from, to);
    expect(held.map((x) => `${x.action}@${x.at.slice(0, 16)}:${x.source}`)).toEqual([
      'room_on@2026-12-14T08:30:authored',
      'room_off@2026-12-14T21:00:hold',
      'room_on@2026-12-15T08:30:authored',
      'room_off@2026-12-15T18:00:authored',
    ]);
  });

  test('a hold made after the off time has no effect on it', () => {
    const from = new Date('2026-12-14T00:00:00Z');
    const to = new Date('2026-12-15T00:00:00Z');
    const base = authoredTransitions(room(), from, to);
    const held = applyHolds(base, [{ wall: 'w', room: 'r', created_at: '2026-12-14T19:00:00Z', until: '2026-12-14T21:00:00Z' }], from, to);
    expect(held.filter((x) => x.action === 'room_off').map((x) => x.source)).toEqual(['authored']);
  });

  test('ISO durations', () => {
    expect(parseIsoDuration('PT4H')).toBe(4 * 3600_000);
    expect(parseIsoDuration('PT1H30M5S')).toBe(5405_000);
    expect(() => parseIsoDuration('P1D')).toThrow();
  });
});
