import { randomBytes } from 'node:crypto';
import type { z } from 'zod';
import type { ErrorCode } from '@ove/facility-api';

export type Code = z.infer<typeof ErrorCode>;
const STATUS: Record<Code, number> = { unauthenticated: 401, forbidden: 403, not_found: 404, invalid: 422, conflict: 409, unavailable: 503, rate_limited: 429, deadline_exceeded: 504 };

export class ApiError extends Error {
  constructor(public code: Code, message: string, public details?: unknown, public headers: Record<string, string> = {}) {
    super(message);
  }
}

export const requestId = () => 'req-' + randomBytes(8).toString('hex');

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
}

export function errorResponse(e: ApiError, rid: string): Response {
  return json({ error: { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}), request_id: rid } }, STATUS[e.code], e.headers);
}

/** Zod issues → `details`. */
export function zodDetails(err: z.ZodError) {
  return err.issues.map((i) => ({ path: i.path.map(String), message: i.message }));
}

export function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new ApiError('invalid', 'request does not match the schema', zodDetails(r.error));
  return r.data;
}

export async function readJson(req: Request): Promise<unknown> {
  const len = Number(req.headers.get('content-length') ?? 0);
  if (len > 256 * 1024) throw new ApiError('invalid', 'body too large');
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError('invalid', 'body is not JSON');
  }
}

export function queryObject(url: URL): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of url.searchParams) out[k] = k === 'limit' ? Number(v) : v;
  return out;
}

export function cookie(req: Request, name: string): string | null {
  const h = req.headers.get('cookie');
  if (!h) return null;
  for (const part of h.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function paginate<T>(all: T[], cursor: string | undefined, limit: number) {
  const start = cursor ? Number(Buffer.from(cursor, 'base64url').toString()) || 0 : 0;
  const items = all.slice(start, start + limit);
  const next = start + limit < all.length ? Buffer.from(String(start + limit)).toString('base64url') : null;
  return { items, next_cursor: next };
}

type Handler = (p: { id: string }) => Promise<Response> | Response;
export class Router {
  private routes: { method: string; re: RegExp; keys: string[]; h: Handler }[] = [];
  on(method: string, path: string, h: Handler) {
    const keys: string[] = [];
    const re = new RegExp('^' + path.replace(/\{(\w+)\}/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
    this.routes.push({ method, re, keys, h });
  }
  match(method: string, path: string): { h: Handler; params: { id: string } } | 'method' | null {
    let methodMismatch = false;
    for (const r of this.routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      if (r.method !== method) {
        methodMismatch = true;
        continue;
      }
      return { h: r.h, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)])) as { id: string } };
    }
    return methodMismatch ? 'method' : null;
  }
}
