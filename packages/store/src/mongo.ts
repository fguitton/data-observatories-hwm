import { MongoClient, type Db } from 'mongodb';
import type { Collection, Doc, Filter, FindOptions, Store } from './types';

class MongoCollection<T extends Doc> implements Collection<T> {
  constructor(private db: Db, private name: string) {}
  private get c() {
    return this.db.collection<Doc>(this.name);
  }
  async get(id: string) {
    return (await this.c.findOne({ _id: id })) as T | null;
  }
  async put(doc: T) {
    await this.c.replaceOne({ _id: doc._id }, doc, { upsert: true });
  }
  async insert(doc: T) {
    try {
      await this.c.insertOne(doc);
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
  }
  async patch(id: string, patch: Partial<T>) {
    const { _id, ...rest } = patch as Doc;
    void _id;
    return (await this.c.findOneAndUpdate({ _id: id }, { $set: rest }, { returnDocument: 'after' })) as T | null;
  }
  async delete(id: string) {
    return (await this.c.deleteOne({ _id: id })).deletedCount === 1;
  }
  async deleteMany(filter: Filter) {
    return (await this.c.deleteMany(filter)).deletedCount;
  }
  async find(filter: Filter = {}, opts: FindOptions = {}) {
    let cur = this.c.find(filter);
    if (opts.sort) cur = cur.sort(opts.sort);
    if (opts.skip) cur = cur.skip(opts.skip);
    if (opts.limit !== undefined) cur = cur.limit(opts.limit);
    return (await cur.toArray()) as T[];
  }
  async count(filter: Filter = {}) {
    return this.c.countDocuments(filter);
  }
}

/** Indexes, including TTL on `expires_at` so retention follows each record's level (09-telemetry.md). */
const INDEXES: Record<string, { key: Record<string, 1 | -1>; ttl?: boolean }[]> = {
  events: [{ key: { time: -1 } }, { key: { wall: 1, time: -1 } }, { key: { output: 1, time: -1 } }, { key: { node: 1, time: -1 } }, { key: { expires_at: 1 }, ttl: true }],
  metrics: [{ key: { target: 1, metric: 1, t: 1 } }, { key: { expires_at: 1 }, ttl: true }],
  audit: [{ key: { time: -1 } }, { key: { expires_at: 1 }, ttl: true }],
  operations: [{ key: { created_at: -1 } }, { key: { targets: 1, created_at: -1 } }],
  drift: [{ key: { target: 1 } }],
  alerts: [{ key: { state: 1, opened_at: -1 } }]
};

export class MongoStore implements Store {
  private constructor(private client: MongoClient, private db: Db) {}
  /** The database is `dbName`, else the one named in the URL's path, else `ove_hwm`. */
  static async connect(url: string, dbName?: string): Promise<MongoStore> {
    const client = new MongoClient(url);
    await client.connect();
    const fromUrl = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.exec(url)?.[1];
    const store = new MongoStore(client, client.db(dbName ?? (fromUrl ? decodeURIComponent(fromUrl) : 'ove_hwm')));
    await store.ensureIndexes();
    return store;
  }
  private async ensureIndexes() {
    for (const [name, specs] of Object.entries(INDEXES)) {
      for (const s of specs) await this.db.collection(name).createIndex(s.key, s.ttl ? { expireAfterSeconds: 0 } : {});
    }
  }
  collection<T extends Doc>(name: string): Collection<T> {
    return new MongoCollection<T>(this.db, name);
  }
  /** Drops every collection; used by the simulated site to start clean. */
  async dropDatabase() {
    await this.db.dropDatabase();
    await this.ensureIndexes();
  }
  async close() {
    await this.client.close();
  }
}
