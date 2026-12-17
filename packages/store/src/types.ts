export type Doc = { _id: string };

/** The MongoDB query subset both implementations support: equality on dotted paths,
 * `$in`, `$nin`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$exists`, `$regex` (+ `$options: 'i'`), `$or`, `$and`. */
export type Filter = Record<string, unknown>;
export type FindOptions = { sort?: Record<string, 1 | -1>; limit?: number; skip?: number };

export interface Collection<T extends Doc> {
  get(id: string): Promise<T | null>;
  /** Insert or replace. */
  put(doc: T): Promise<void>;
  /** Insert only; false when the ID exists. */
  insert(doc: T): Promise<boolean>;
  /** Shallow-merge `patch` into the document, returning the new document or null. */
  patch(id: string, patch: Partial<T>): Promise<T | null>;
  delete(id: string): Promise<boolean>;
  deleteMany(filter: Filter): Promise<number>;
  find(filter?: Filter, opts?: FindOptions): Promise<T[]>;
  count(filter?: Filter): Promise<number>;
}

export interface Store {
  collection<T extends Doc>(name: string): Collection<T>;
  close(): Promise<void>;
}
