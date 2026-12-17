import { ErrorBody, Page } from '@ove/facility-api';
import { z } from 'zod';

/** Error codes from the API, plus two the client produces itself. */
export type ApiErrorCode = z.infer<typeof ErrorBody>['error']['code'] | 'network' | 'bad_response';

const STATUS_CODES: Record<number, ApiErrorCode> = {
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'invalid',
  429: 'rate_limited',
  // From the console's own proxy when the controller is down.
  502: 'network',
  503: 'unavailable',
  504: 'deadline_exceeded'
};

export class ApiError extends Error {
  override readonly name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    message: string,
    readonly requestId: string | null = null,
    readonly details: unknown = undefined,
    readonly retryAfter: number | null = null
  ) {
    super(message);
  }
}

export const isApiError = (e: unknown): e is ApiError => e instanceof ApiError;

/** A sentence for people. Keeps the request id so support can find the record. */
export function describeError(e: unknown): string {
  if (!isApiError(e)) return e instanceof Error ? e.message : String(e);
  const base: Record<ApiErrorCode, string> = {
    unauthenticated: 'Your session has ended. Sign in again.',
    forbidden: 'You do not hold a grant that covers this.',
    not_found: 'Not found.',
    invalid: 'The request was not accepted.',
    conflict: 'This conflicts with something that already exists.',
    unavailable: 'The target or its site cannot be reached now. Nothing was queued.',
    rate_limited: 'Too many requests. Wait a moment and try again.',
    deadline_exceeded: 'The operation did not finish in time.',
    network: 'The controller cannot be reached.',
    bad_response: 'The controller sent a response this console does not understand.'
  };
  const msg = e.message && e.message !== base[e.code] ? `${base[e.code]} ${e.message}` : base[e.code];
  const retry = e.retryAfter ? ` Retry after ${e.retryAfter} s.` : '';
  return `${msg}${retry}${e.requestId ? ` (request ${e.requestId})` : ''}`;
}

/** Field errors from an `invalid` response, when the API lists them. */
export function fieldErrors(e: unknown): string[] {
  if (!isApiError(e) || e.code !== 'invalid' || !e.details) return [];
  const d = e.details as unknown;
  if (Array.isArray(d)) {
    return d.map((x) => {
      if (x && typeof x === 'object') {
        const o = x as { path?: unknown; field?: unknown; message?: unknown };
        const path = Array.isArray(o.path) ? o.path.join('.') : typeof o.field === 'string' ? o.field : '';
        return `${path ? `${path}: ` : ''}${typeof o.message === 'string' ? o.message : JSON.stringify(x)}`;
      }
      return String(x);
    });
  }
  if (typeof d === 'object') return Object.entries(d as Record<string, unknown>).map(([k, v]) => `${k}: ${String(v)}`);
  return [String(d)];
}

export type Query = Record<string, string | number | boolean | null | undefined>;

export function buildUrl(path: string, query?: Query, base = '/api/v1'): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return `${base}${path}${s ? `?${s}` : ''}`;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RequestOptions<T extends z.ZodType | undefined> {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Query;
  body?: unknown;
  schema?: T;
  /** Defaults to `/api/v1`. Sign-in uses `''` (paths under `/auth`). */
  base?: string;
  signal?: AbortSignal;
  fetch?: FetchLike;
}

async function toApiError(res: Response): Promise<ApiError> {
  const retry = Number(res.headers.get('retry-after'));
  const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : null;
  let raw: unknown = null;
  try {
    raw = await res.json();
  } catch {
    /* not JSON: a proxy page, for instance */
  }
  const parsed = ErrorBody.safeParse(raw);
  if (parsed.success) {
    const { code, message, details, request_id } = parsed.data.error;
    return new ApiError(res.status, code, message, request_id, details, retryAfter);
  }
  const code = STATUS_CODES[res.status] ?? (res.status >= 500 ? 'unavailable' : 'bad_response');
  return new ApiError(res.status, code, res.statusText || `HTTP ${res.status}`, null, raw ?? undefined, retryAfter);
}

/** One request to the facility API. Parses success bodies with the given schema and errors with ErrorBody. */
export async function request<T extends z.ZodType | undefined = undefined>(
  path: string,
  opts: RequestOptions<T> = {}
): Promise<T extends z.ZodType ? z.infer<T> : unknown> {
  const f = opts.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await f(buildUrl(path, opts.query, opts.base ?? '/api/v1'), {
      method: opts.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as never;
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    if (!opts.schema) return undefined as never;
    throw new ApiError(res.status, 'bad_response', 'Response is not JSON');
  }
  if (!opts.schema) return raw as never;
  const parsed = opts.schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(res.status, 'bad_response', `Response does not match the API schema at ${path}`, null, parsed.error.issues);
  }
  return parsed.data as never;
}

export const get = <T extends z.ZodType>(path: string, schema: T, query?: Query, signal?: AbortSignal) =>
  request(path, { schema, query, signal });

export function getPage<T extends z.ZodType>(path: string, item: T, query?: Query, signal?: AbortSignal) {
  return request(path, { schema: Page(item), query, signal }) as Promise<{ items: z.infer<T>[]; next_cursor: string | null }>;
}

/** Reads every page up to `max` items. Used for small admin lists (sites, rooms, walls, grants). */
export async function getAll<T extends z.ZodType>(path: string, item: T, query: Query = {}, max = 2000, f?: FetchLike) {
  const out: z.infer<T>[] = [];
  let cursor: string | null = null;
  do {
    const page = (await request(path, { schema: Page(item), query: { ...query, cursor, limit: 500 }, fetch: f })) as {
      items: z.infer<T>[];
      next_cursor: string | null;
    };
    out.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor && out.length < max);
  return out;
}

export const post = <T extends z.ZodType | undefined = undefined>(path: string, body: unknown, schema?: T) =>
  request(path, { method: 'POST', body, schema });
export const patch = <T extends z.ZodType>(path: string, body: unknown, schema: T) =>
  request(path, { method: 'PATCH', body, schema });
export const del = (path: string) => request(path, { method: 'DELETE' });

/** Encodes an ID for a path segment. Output IDs contain a slash (`obs-node-07/DP-1`). */
export const seg = (id: string) => encodeURIComponent(id);
