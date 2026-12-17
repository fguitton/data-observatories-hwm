// Telemetry buffer on the node (bun:sqlite) with a hard cap; dropped records are counted (09-telemetry.md).
import { Database } from 'bun:sqlite';
import type { TelemetryRecord } from '@ove/spec-schema';

export class TelemetryBuffer {
  private db: Database;
  dropped = 0;
  constructor(path: string, private maxBytes: number, private maxAgeMs: number, private now: () => number = () => Date.now()) {
    this.db = new Database(path);
    this.db.run('PRAGMA journal_mode = WAL');
    this.db.run('CREATE TABLE IF NOT EXISTS records (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL)');
    this.db.run('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    const d = this.db.query<{ v: string }, []>("SELECT v FROM meta WHERE k = 'dropped'").get();
    this.dropped = d ? Number(d.v) : 0;
  }
  setLimits(maxBytes: number, maxAgeMs: number) {
    this.maxBytes = maxBytes;
    this.maxAgeMs = maxAgeMs;
  }
  push(r: TelemetryRecord) {
    const body = JSON.stringify(r);
    this.db.query('INSERT INTO records (at, bytes, body) VALUES (?, ?, ?)').run(this.now(), body.length, body);
    this.enforce();
  }
  private enforce() {
    const old = this.db.query('DELETE FROM records WHERE at < ?').run(this.now() - this.maxAgeMs);
    let dropped = old.changes;
    let total = this.bytes();
    while (total > this.maxBytes) {
      const row = this.db.query<{ id: number; bytes: number }, []>('SELECT id, bytes FROM records ORDER BY id LIMIT 1').get();
      if (!row) break;
      this.db.query('DELETE FROM records WHERE id = ?').run(row.id);
      total -= row.bytes;
      dropped++;
    }
    if (dropped) this.addDropped(dropped);
  }
  addDropped(n: number) {
    this.dropped += n;
    this.db.query("INSERT INTO meta (k, v) VALUES ('dropped', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(this.dropped));
  }
  bytes(): number {
    return this.db.query<{ n: number | null }, []>('SELECT SUM(bytes) AS n FROM records').get()?.n ?? 0;
  }
  peek(limit: number): { ids: number[]; records: TelemetryRecord[] } {
    const rows = this.db.query<{ id: number; body: string }, [number]>('SELECT id, body FROM records ORDER BY id LIMIT ?').all(limit);
    return { ids: rows.map((r) => r.id), records: rows.map((r) => JSON.parse(r.body)) };
  }
  ack(ids: number[], droppedReported: number) {
    if (ids.length) this.db.query(`DELETE FROM records WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
    if (droppedReported) {
      this.dropped = Math.max(0, this.dropped - droppedReported);
      this.db.query("INSERT INTO meta (k, v) VALUES ('dropped', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(this.dropped));
    }
  }
  count(): number {
    return this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM records').get()!.n;
  }
  close() {
    this.db.close();
  }
}
