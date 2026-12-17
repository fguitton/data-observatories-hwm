import { describe, expect, test } from 'bun:test';
import { Site } from '@ove/facility-api';
import { z } from 'zod';

import { ApiError, buildUrl, describeError, fieldErrors, getAll, request } from '../src/lib/api';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const fetchOf = (res: Response | (() => Response) | Error) => async (_url: string, _init?: RequestInit) => {
  if (res instanceof Error) throw res;
  return typeof res === 'function' ? res() : res;
};

const fail = (p: Promise<unknown>): Promise<ApiError> =>
  p.then(
    () => {
      throw new Error('expected the request to fail');
    },
    (e: ApiError) => e
  );

describe('buildUrl', () => {
  test('drops empty values and encodes', () => {
    expect(buildUrl('/events', { wall: 'observatory', positions: '4:2', text: '', cursor: null, limit: 100 })).toBe('/api/v1/events?wall=observatory&positions=4%3A2&limit=100');
    expect(buildUrl('/auth/email/start', undefined, '')).toBe('/auth/email/start');
  });
});

describe('request', () => {
  test('parses a success body with the schema', async () => {
    const site = { id: 'observatory', name: 'Observatory', bridges: [], relays: [], rooms: [] };
    expect(await request('/sites/observatory', { schema: Site, fetch: fetchOf(json(200, site)) })).toEqual(site);
  });

  test('turns an ErrorBody into an ApiError with code and request id', async () => {
    const body = { error: { code: 'forbidden', message: 'No grant covers room observatory-room', request_id: 'req-1' } };
    const e = await fail(request('/operations', { method: 'POST', body: {}, fetch: fetchOf(json(403, body)) }));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.status).toBe(403);
    expect(e.code).toBe('forbidden');
    expect(e.requestId).toBe('req-1');
    expect(describeError(e)).toContain('(request req-1)');
  });

  test('falls back to the HTTP status when the body is not an ErrorBody', async () => {
    const e = await fail(request('/x', { fetch: fetchOf(new Response('<html>bad gateway</html>', { status: 503, statusText: 'Service Unavailable' })) }));
    expect(e.code).toBe('unavailable');
    expect(e.requestId).toBeNull();
    const e2 = await fail(request('/x', { fetch: fetchOf(new Response('nope', { status: 418 })) }));
    expect(e2.code).toBe('bad_response');
    const e3 = await fail(request('/x', { fetch: fetchOf(new Response('Bad Gateway', { status: 502 })) }));
    expect(e3.code).toBe('network');
  });

  test('keeps Retry-After on 429', async () => {
    const body = { error: { code: 'rate_limited', message: 'slow down', request_id: 'r' } };
    const e = await fail(request('/x', { fetch: fetchOf(json(429, body, { 'retry-after': '7' })) }));
    expect(e.retryAfter).toBe(7);
    expect(describeError(e)).toContain('Retry after 7 s');
  });

  test('network failures become code network', async () => {
    const e = await fail(request('/x', { fetch: fetchOf(new TypeError('Failed to fetch')) }));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.code).toBe('network');
    expect(e.status).toBe(0);
  });

  test('a body that does not match the schema is bad_response', async () => {
    const e = await fail(request('/sites/x', { schema: Site, fetch: fetchOf(json(200, { id: 'x' })) }));
    expect(e.code).toBe('bad_response');
  });

  test('204 returns undefined', async () => {
    expect(await request('/holds/h1', { method: 'DELETE', fetch: fetchOf(new Response(null, { status: 204 })) })).toBeUndefined();
  });

  test('invalid details are listed per field', async () => {
    const body = { error: { code: 'invalid', message: 'bad', request_id: 'r', details: [{ path: ['reason'], message: 'Too short' }] } };
    const e = await fail(request('/operations', { fetch: fetchOf(json(422, body)) }));
    expect(fieldErrors(e)).toEqual(['reason: Too short']);
  });

  test('sends JSON with the session cookie', async () => {
    let seen: RequestInit | undefined;
    let url = '';
    await request('/holds', {
      method: 'POST',
      body: { a: 1 },
      fetch: async (u, init) => {
        url = u;
        seen = init;
        return json(200, {});
      }
    });
    expect(url).toBe('/api/v1/holds');
    expect(seen?.credentials).toBe('same-origin');
    expect((seen?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(seen?.body).toBe('{"a":1}');
  });
});

describe('getAll', () => {
  test('follows next_cursor', async () => {
    const calls: string[] = [];
    const pages: Record<string, unknown> = {
      first: { items: [{ n: 1 }, { n: 2 }], next_cursor: 'c2' },
      c2: { items: [{ n: 3 }], next_cursor: null }
    };
    const out = await getAll('/things', z.object({ n: z.number() }), {}, 2000, async (u) => {
      calls.push(u);
      const c = new URL(u, 'http://x').searchParams.get('cursor') ?? 'first';
      return json(200, pages[c]);
    });
    expect(out.map((x) => x.n)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('limit=500');
  });
});
