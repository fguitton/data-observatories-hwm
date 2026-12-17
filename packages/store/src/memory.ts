import type { Collection, Doc, Filter, FindOptions, Store } from './types';

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function cmp(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  return (a as number) < (b as number) ? -1 : 1;
}

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && Object.keys(cond).some((k) => k.startsWith('$'))) {
    const c = cond as Record<string, unknown>;
    for (const [op, arg] of Object.entries(c)) {
      switch (op) {
        case '$in':
          if (!(arg as unknown[]).some((x) => eq(value, x))) return false;
          break;
        case '$nin':
          if ((arg as unknown[]).some((x) => eq(value, x))) return false;
          break;
        case '$ne':
          if (eq(value, arg)) return false;
          break;
        case '$gt':
          if (value === undefined || value === null || cmp(value, arg) <= 0) return false;
          break;
        case '$gte':
          if (value === undefined || value === null || cmp(value, arg) < 0) return false;
          break;
        case '$lt':
          if (value === undefined || value === null || cmp(value, arg) >= 0) return false;
          break;
        case '$lte':
          if (value === undefined || value === null || cmp(value, arg) > 0) return false;
          break;
        case '$exists':
          if ((value !== undefined) !== Boolean(arg)) return false;
          break;
        case '$regex': {
          const re = arg instanceof RegExp ? arg : new RegExp(String(arg), String(c.$options ?? ''));
          if (typeof value !== 'string' || !re.test(value)) return false;
          break;
        }
        case '$options':
          break;
        default:
          throw new Error(`memory store: unsupported operator ${op}`);
      }
    }
    return true;
  }
  return eq(value, cond);
}

function eq(value: unknown, cond: unknown): boolean {
  if (Array.isArray(value) && !Array.isArray(cond)) return value.some((v) => eq(v, cond));
  if (value === cond) return true;
  if (value === undefined && cond === null) return true;
  if (typeof value === 'object' && typeof cond === 'object') return JSON.stringify(value) === JSON.stringify(cond);
  return false;
}

export function matches(doc: unknown, filter: Filter): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!(cond as Filter[]).some((f) => matches(doc, f))) return false;
    } else if (key === '$and') {
      if (!(cond as Filter[]).every((f) => matches(doc, f))) return false;
    } else if (!matchValue(getPath(doc, key), cond)) return false;
  }
  return true;
}

class MemoryCollection<T extends Doc> implements Collection<T> {
  private docs = new Map<string, T>();
  async get(id: string) {
    const d = this.docs.get(id);
    return d ? structuredClone(d) : null;
  }
  async put(doc: T) {
    this.docs.set(doc._id, structuredClone(doc));
  }
  async insert(doc: T) {
    if (this.docs.has(doc._id)) return false;
    this.docs.set(doc._id, structuredClone(doc));
    return true;
  }
  async patch(id: string, patch: Partial<T>) {
    const d = this.docs.get(id);
    if (!d) return null;
    const next = { ...d, ...structuredClone(patch), _id: id } as T;
    this.docs.set(id, next);
    return structuredClone(next);
  }
  async delete(id: string) {
    return this.docs.delete(id);
  }
  async deleteMany(filter: Filter) {
    let n = 0;
    for (const [id, d] of this.docs) if (matches(d, filter)) {
      this.docs.delete(id);
      n++;
    }
    return n;
  }
  async find(filter: Filter = {}, opts: FindOptions = {}) {
    let out = [...this.docs.values()].filter((d) => matches(d, filter));
    if (opts.sort) {
      const keys = Object.entries(opts.sort);
      out.sort((a, b) => {
        for (const [k, dir] of keys) {
          const c = cmp(getPath(a, k), getPath(b, k));
          if (c !== 0) return c * dir;
        }
        return 0;
      });
    }
    if (opts.skip) out = out.slice(opts.skip);
    if (opts.limit !== undefined) out = out.slice(0, opts.limit);
    return out.map((d) => structuredClone(d));
  }
  async count(filter: Filter = {}) {
    let n = 0;
    for (const d of this.docs.values()) if (matches(d, filter)) n++;
    return n;
  }
}

export class MemoryStore implements Store {
  private cols = new Map<string, MemoryCollection<Doc>>();
  collection<T extends Doc>(name: string): Collection<T> {
    let c = this.cols.get(name);
    if (!c) this.cols.set(name, (c = new MemoryCollection()));
    return c as unknown as Collection<T>;
  }
  async close() {}
}
