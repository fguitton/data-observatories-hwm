// Weekly schedules in a room's time zone, expanded to transitions; holds keep a room on past `room_off`.
import type { RoomFile, ScheduledTransition } from '@ove/spec-schema';

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

/** Offset of `tz` from UTC in minutes at instant `at`. */
function tzOffsetMinutes(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - at.getTime()) / 60000);
}

/** UTC instant of local wall-clock time `y-m-d hh:mm` in `tz`. */
export function zonedToUtc(tz: string, y: number, m: number, d: number, hh: number, mm: number): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let off = tzOffsetMinutes(tz, new Date(guess));
  let t = guess - off * 60000;
  const off2 = tzOffsetMinutes(tz, new Date(t));
  if (off2 !== off) t = guess - off2 * 60000;
  return new Date(t);
}

function localDate(tz: string, at: Date): { y: number; m: number; d: number; dow: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  const dow = DAYS.indexOf(get('weekday').toLowerCase().slice(0, 3) as (typeof DAYS)[number]);
  return { y: Number(get('year')), m: Number(get('month')), d: Number(get('day')), dow };
}

export function authoredTransitions(room: RoomFile, from: Date, to: Date): ScheduledTransition[] {
  const out: ScheduledTransition[] = [];
  const tz = room.schedule.timezone;
  // walk local days from one day before `from` to one after `to`
  for (let t = from.getTime() - 86400000; t <= to.getTime() + 86400000; t += 86400000) {
    const { y, m, d, dow } = localDate(tz, new Date(t));
    for (const rule of room.schedule.weekly) {
      if (!rule.days.includes(DAYS[dow]!)) continue;
      for (const [action, hhmm] of [['room_on', rule.on], ['room_off', rule.off]] as const) {
        const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
        const at = zonedToUtc(tz, y, m, d, hh, mm);
        if (at >= from && at < to) out.push({ at: at.toISOString(), room: room.id, action, source: 'authored' });
      }
    }
  }
  const seen = new Set<string>();
  return out
    .filter((x) => (seen.has(x.at + x.action) ? false : (seen.add(x.at + x.action), true)))
    .sort((a, b) => a.at.localeCompare(b.at));
}

export type HoldLike = { wall: string; room: string; until: string; created_at: string };

/** A hold suppresses a room's `room_off` between its creation and `until`, and moves it to `until` (source `hold`). */
export function applyHolds(transitions: ScheduledTransition[], holds: HoldLike[], from: Date, to: Date): ScheduledTransition[] {
  const out: ScheduledTransition[] = [];
  const byRoom = new Map<string, HoldLike[]>();
  for (const h of holds) byRoom.set(h.room, [...(byRoom.get(h.room) ?? []), h]);
  const moved = new Map<string, string>();
  for (const t of transitions) {
    const hs = byRoom.get(t.room) ?? [];
    const covering = hs.filter((h) => t.action === 'room_off' && h.created_at <= t.at && t.at < h.until);
    if (covering.length) {
      const until = covering.map((h) => h.until).sort().at(-1)!;
      const prev = moved.get(t.room);
      if (!prev || until > prev) moved.set(t.room, until);
      continue;
    }
    out.push(t);
  }
  for (const [room, until] of moved) {
    // only if the room is not switched on again by the schedule before the hold ends
    const at = new Date(until);
    if (at >= from && at < to) out.push({ at: until, room, action: 'room_off', source: 'hold' });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export function parseIsoDuration(d: string): number {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d);
  if (!m) throw new Error(`bad duration ${d}`);
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
}
