// The one event store: controller events here, device telemetry through the ingest service (09-telemetry.md).
import type { z } from 'zod';
import type { Event as EventT, EventQuery } from '@ove/facility-api';
import type { Filter } from '@ove/store';
import type { Ctx } from './context';
import { escapeRegex, iso, newId } from './util';

export type EventDoc = z.infer<typeof EventT> & { _id: string; expires_at: Date };
export const LEVELS = ['debug', 'info', 'warning', 'error', 'critical'] as const;
const DAY = 86400000;

/** Retention by level and kind (09-telemetry.md): debug/info 14 d, warning/error 90 d, crashes, operations, audit, alerts 2 years. */
export function retentionMs(source: string, level: string): number {
  if (['crash', 'operation', 'audit', 'alert'].includes(source)) return 730 * DAY;
  if (level === 'debug' || level === 'info') return 14 * DAY;
  return 90 * DAY;
}

export type NewEvent = Partial<Omit<z.infer<typeof EventT>, 'id' | 'time' | 'source' | 'level' | 'message'>> & Pick<z.infer<typeof EventT>, 'source' | 'level' | 'message'> & { time?: string };

export function eventFor(ctx: Ctx, e: NewEvent, producer = 'controller'): EventDoc {
  const time = e.time ?? iso(ctx.clock());
  const t = ctx.topo;
  let { site, room = null, wall = null, c = null, r = null, node = null, output = null, panel = null } = e;
  if (t && output && !wall) {
    const o = t.outputs.get(output);
    if (o) ({ wall, c, r, room, node, site } = { wall: o.wall, c: o.c, r: o.r, room: o.room, node: o.node, site: o.site });
  }
  if (t && panel && !room) {
    const p = t.panels.get(panel);
    if (p) ({ room, wall, c, r, site } = { room: p.room, wall: p.wall, c: p.c, r: p.r, site: p.site });
  }
  if (t && node && !site) site = t.nodes.get(node)?.site;
  if (t && wall && !room) room = t.walls.get(wall)?.room ?? null;
  if (t && room && !site) site = t.rooms.get(room)?.site;
  const id = newId('ev');
  return {
    _id: id,
    id,
    time,
    source: e.source,
    level: e.level,
    message: e.message.slice(0, 8192),
    site: site ?? t?.state.sites[0]?.id ?? 'unknown',
    room,
    wall,
    c,
    r,
    node,
    output,
    panel,
    spec_generation: e.spec_generation ?? null,
    annotations: e.annotations ?? {},
    producer: e.producer ?? producer,
    boot_id: e.boot_id ?? null,
    seq: e.seq ?? null,
    clock_flagged: e.clock_flagged ?? false,
    expires_at: new Date(new Date(time).getTime() + retentionMs(e.source, e.level))
  };
}

export async function emitEvent(ctx: Ctx, e: NewEvent): Promise<EventDoc> {
  const doc = eventFor(ctx, e);
  await ctx.store.collection<EventDoc>('events').insert(doc);
  ctx.bus.publish('events', 'event', publicEvent(doc));
  return doc;
}

export function publicEvent(d: EventDoc): z.infer<typeof EventT> {
  const { _id, expires_at, ...rest } = d;
  void _id;
  void expires_at;
  return rest;
}

export const CONSOLE_SOURCES = ['console', 'exception'];

/** Mongo filter for an event query. `readable` limits results to what the reader's grants cover (null = all). */
export function eventFilter(q: z.infer<typeof EventQuery>, opts: { console: boolean; readable: { sites: string[]; rooms: string[]; walls: string[] } | null }): Filter {
  const and: Filter[] = [];
  for (const k of ['site', 'room', 'wall', 'node', 'output', 'panel'] as const) if (q[k]) and.push({ [k]: q[k] });
  if (q.positions) and.push({ $or: q.positions.split(',').map((p) => ({ c: Number(p.split(':')[0]), r: Number(p.split(':')[1]) })) });
  if (q.from) and.push({ time: { $gte: q.from } });
  if (q.to) and.push({ time: { $lt: q.to } });
  if (q.sources) and.push({ source: { $in: q.sources.split(',').map((s) => s.trim()) } });
  if (!opts.console) and.push({ source: { $nin: CONSOLE_SOURCES } });
  if (q.min_level) and.push({ level: { $in: LEVELS.slice(LEVELS.indexOf(q.min_level)) } });
  if (q.annotation) {
    const m = /^([\w-]+)\.([\w-]+):(.+)$/.exec(q.annotation)!;
    and.push({ [`annotations.${m[1]}.${m[2]}`]: m[3] });
  }
  if (q.text) and.push({ message: { $regex: escapeRegex(q.text), $options: 'i' } });
  if (opts.readable) and.push({ $or: [{ site: { $in: opts.readable.sites } }, { room: { $in: opts.readable.rooms } }, { wall: { $in: opts.readable.walls } }] });
  return and.length ? { $and: and } : {};
}

export function encodeCursor(time: string, id: string) {
  return Buffer.from(`${time}|${id}`).toString('base64url');
}
export function decodeCursor(c: string): { time: string; id: string } | null {
  const [time, id] = Buffer.from(c, 'base64url').toString().split('|');
  return time && id ? { time, id } : null;
}

export async function queryEvents(ctx: Ctx, filter: Filter, cursor: string | undefined, limit: number) {
  const and: Filter[] = [filter];
  const cur = cursor ? decodeCursor(cursor) : null;
  if (cur) and.push({ $or: [{ time: { $lt: cur.time } }, { time: cur.time, _id: { $lt: cur.id } }] });
  const docs = await ctx.store.collection<EventDoc>('events').find({ $and: and }, { sort: { time: -1, _id: -1 }, limit: limit + 1 });
  const items = docs.slice(0, limit).map(publicEvent);
  const last = items.at(-1);
  return { items, next_cursor: docs.length > limit && last ? encodeCursor(last.time, last.id) : null };
}
