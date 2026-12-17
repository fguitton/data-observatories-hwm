// The ingest service: a separate process from the controller, writing to the same store (02-architecture.md).
import { randomBytes } from 'node:crypto';
import { importPublicPem, TelemetryBatch, verifyDocument, type NodeSpec } from '@ove/spec-schema';
import type { Store } from '@ove/store';

const DAY = 86400000;
const CLOCK_FLAG_MS = 50;

type DeviceDoc = { _id: string; kind: 'node' | 'bridge'; public_key: string };
type SpecHistory = { _id: string; spec: NodeSpec };
type TopoIndex = { _id: string; walls: Record<string, string>; rooms: Record<string, string>; nodes: Record<string, string> };

function retentionMs(source: string, level: string) {
  if (source === 'crash') return 730 * DAY;
  if (level === 'debug' || level === 'info') return 14 * DAY;
  return 90 * DAY;
}

export type IngestStats = { accepted: number; rejected: number; records: number; dropped_reported: number };

export function createIngest(store: Store, opts: { now?: () => Date; publish?: (event: unknown) => void } = {}) {
  const now = opts.now ?? (() => new Date());
  const stats: IngestStats = { accepted: 0, rejected: 0, records: 0, dropped_reported: 0 };
  const specCache = new Map<string, NodeSpec | null>();

  async function specFor(node: string, gen: number | null) {
    if (gen === null) return null;
    const key = `node:${node}@${gen}`;
    if (!specCache.has(key)) specCache.set(key, (await store.collection<SpecHistory>('spec_history').get(key))?.spec ?? null);
    return specCache.get(key)!;
  }

  async function accept(raw: unknown): Promise<{ status: number; body: unknown }> {
    const parsed = TelemetryBatch.safeParse(raw);
    if (!parsed.success) return (stats.rejected++, { status: 422, body: { error: { code: 'invalid', message: parsed.error.issues[0]?.message ?? 'invalid batch' } } });
    const batch = parsed.data;
    // The producer must be an enrolled device whose key signed the batch.
    const dev = await store.collection<DeviceDoc>('devices').get(batch.producer);
    if (!dev || dev.kind !== batch.producer_kind || !verifyDocument(importPublicPem(dev.public_key), batch)) return (stats.rejected++, { status: 401, body: { error: { code: 'unauthenticated', message: 'unknown producer or bad signature' } } });
    const topo = await store.collection<TopoIndex>('kv').get('topology_index');
    const events = store.collection<Record<string, unknown> & { _id: string }>('events');
    for (const r of batch.records) {
      // A node may only report about itself.
      if (batch.producer_kind === 'node' && r.node !== batch.producer) continue;
      // Position comes from the spec generation in force when the record was made, so queries stay right after moves.
      const spec = r.node ? await specFor(r.node, r.spec_generation) : null;
      const out = spec?.outputs.find((o) => o.output === r.output || o.connector === r.connector) ?? null;
      const wall = out?.wall ?? null;
      const room = wall ? (topo?.walls[wall] ?? null) : null;
      const site = (room && topo?.rooms[room]) || (r.node && topo?.nodes[r.node]) || 'unknown';
      const id = `ev-${Date.now().toString(36).padStart(9, '0')}${randomBytes(6).toString('hex')}`;
      await events.insert({
        _id: id,
        id,
        time: r.time,
        source: r.source,
        level: r.level,
        message: r.message,
        site,
        room,
        wall,
        c: out?.c ?? null,
        r: out?.r ?? null,
        node: r.node,
        output: out?.output ?? r.output,
        panel: r.panel,
        spec_generation: r.spec_generation,
        annotations: r.annotations,
        producer: batch.producer,
        boot_id: r.boot_id,
        seq: r.seq,
        clock_flagged: r.clock_offset_ms !== null && Math.abs(r.clock_offset_ms) > CLOCK_FLAG_MS,
        expires_at: new Date(new Date(r.time).getTime() + retentionMs(r.source, r.level))
      });
      stats.records++;
    }
    if (batch.dropped > 0) {
      stats.dropped_reported += batch.dropped;
      const id = `ev-${Date.now().toString(36).padStart(9, '0')}${randomBytes(6).toString('hex')}`;
      await events.insert({ _id: id, id, time: batch.sent_at, source: 'kernel', level: 'warning', message: `${batch.dropped} telemetry record(s) dropped on the producer (rate limit or buffer cap)`, site: (batch.producer_kind === 'node' && topo?.nodes[batch.producer]) || 'unknown', room: null, wall: null, c: null, r: null, node: batch.producer_kind === 'node' ? batch.producer : null, output: null, panel: null, spec_generation: null, annotations: {}, producer: batch.producer, boot_id: null, seq: null, clock_flagged: false, expires_at: new Date(now().getTime() + 90 * DAY) });
    }
    stats.accepted++;
    return { status: 202, body: { accepted: batch.records.length } };
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true, ...stats });
    if (url.pathname !== '/ingest/v1/batch' || req.method !== 'POST') return Response.json({ error: { code: 'not_found', message: 'no such route' } }, { status: 404 });
    if (Number(req.headers.get('content-length') ?? 0) > 16 * 1024 * 1024) return Response.json({ error: { code: 'invalid', message: 'batch too large' } }, { status: 413 });
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return Response.json({ error: { code: 'invalid', message: 'not JSON' } }, { status: 422 });
    }
    const r = await accept(raw);
    return Response.json(r.body, { status: r.status });
  }

  return { fetch, accept, stats };
}
