// Facility API v1 over Bun's HTTP and WebSocket server, without a framework (03-technology.md, HTTP server).
import type { Server, ServerWebSocket } from 'bun';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import {
  API_VERSION, ClientPatch, ClientRequest, EventQuery, FrameImageQuery, ConfigurationImport, ConfigurationPut, EnrolmentApprove, WallSetupDraft, WallSetupFlash, WallSetupStart, FrameQuery, FrameWatchRenew, FrameWatchRequest, GrantRequest, HoldRequest, OperationKind, OperationRequest, PACKAGE_VERSION, PersonPatch, PersonRequest, ScheduleQuery, SeriesQuery, TokenRequest
} from '@ove/facility-api';
import { RateLimiter } from '@ove/spec-schema';
import { matches } from '@ove/store';
import { activeGrants, audit, can, canRead, clients, grants, people, readable, ROLE_KINDS, type ClientDoc, type GrantDoc, type PersonDoc, type Principal, type AuditDoc } from '../access';
import { alertDocs, publicAlert } from '../alerts';
import { clientBySubject, connections, endSession, exchangeCode, issueAuthCode, personForSession, principalForBearer, refreshTokens, revokeConnection, revokeToken, startEmailSignIn, verifyEmailSignIn } from '../auth';
import { roomTransitions } from '../derive';
import { CONSOLE_SOURCES, eventFilter, queryEvents } from '../events';
import type { Hwm } from '../hwm';
import { OpError } from '../operations';
import type { Handlers, RawChannel } from '../sessions';
import { WatchLimitError } from '../frames';
import { bridgeState, nodeState, outputState, panelState, wallSummary, type MetricDoc } from '../state';
import { iso, newId } from '../util';
import { ApiError, cookie, errorResponse, json, paginate, parseOrThrow, queryObject, readJson, requestId, Router } from './http';

const SESSION_COOKIE = 'hwm_session';
const MAX_STREAMS_PER_PRINCIPAL = 8;
const ListQuery = z.object({ cursor: z.string().optional(), limit: z.int().min(1).max(500).default(100) });

type WsData = { handlers?: Handlers; remote: string };

export function createApi(hwm: Hwm) {
  const ctx = hwm.ctx;
  const limiter = new RateLimiter(ctx.config.rateLimitPerSecond);
  const streams = new Map<string, number>();

  async function principalOf(req: Request): Promise<Principal | null> {
    let client: ClientDoc | null = null;
    if (ctx.config.clientCertHeader) {
      const subject = req.headers.get(ctx.config.clientCertHeader);
      if (subject) {
        client = await clientBySubject(ctx, subject);
        if (!client || !client.active) throw new ApiError('unauthenticated', 'unknown or inactive client certificate');
      }
    }
    const auth = req.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) {
      const p = await principalForBearer(ctx, auth.slice(7), client);
      if (!p) throw new ApiError('unauthenticated', 'invalid or expired access token, or presented by another client');
      return p;
    }
    const sess = cookie(req, SESSION_COOKIE);
    if (sess) {
      const person = await personForSession(ctx, sess);
      if (person) return { kind: 'person', person, via: 'console', client: null, connection: null };
    }
    return client ? { kind: 'client', client } : null;
  }

  const principalKey = (p: Principal) => (p.kind === 'client' ? `c:${p.client.id}` : `p:${p.person.id}`);
  const topo = () => {
    if (!ctx.topo) throw new ApiError('unavailable', 'no desired state loaded');
    return ctx.topo;
  };
  const opError = (e: unknown) => {
    if (e instanceof OpError) return new ApiError(e.code, e.message, e.details);
    return e;
  };

  // ── routes ──
  const build = function (req: Request, url: URL, pr: Principal | null): Router {
    const r = new Router();
    const need = (): Principal => {
      if (!pr) throw new ApiError('unauthenticated', 'sign in, or present a client certificate');
      return pr;
    };
    const needCap = async (cap: 'read' | 'console' | 'audit' | 'admin' | 'ack_alert', fp: ReturnType<NonNullable<typeof ctx.topo>['footprint']> | null = null) => {
      const p = need();
      if (cap === 'read') return p;
      if (!(await can(ctx, p, fp, { cap }))) throw new ApiError('forbidden', `this needs the ${cap} capability`);
      return p;
    };
    const reader = async () => readable(ctx, need());
    const list = () => parseOrThrow(ListQuery, queryObject(url));

    // topology
    r.on('GET', '/sites', async () => {
      const rd = await reader();
      const t = topo();
      const all = [...t.sites.keys()].filter((id) => canRead(rd, t.footprint(id)) || (rd && t.roomsOfSite(id).some((x) => canRead(rd, t.footprint(x.id))))).sort().map((id) => t.site(id)!);
      const q = list();
      return json(paginate(all, q.cursor, q.limit));
    });
    r.on('GET', '/sites/{id}', async ({ id }) => {
      const rd = await reader();
      const s = topo().site(id);
      if (!s || !(canRead(rd, topo().footprint(id)) || (rd && s.rooms.some((x) => canRead(rd, topo().footprint(x)))))) throw new ApiError('not_found', `unknown site ${id}`);
      return json(s);
    });
    const simple = (path: string, ids: () => string[], get: (id: string) => unknown) => {
      r.on('GET', path, async () => {
        const rd = await reader();
        const q = list();
        const all = ids().filter((id) => canRead(rd, topo().footprint(id))).sort().map(get);
        return json(paginate(all, q.cursor, q.limit));
      });
      r.on('GET', `${path}/{id}`, async ({ id }) => {
        const rd = await reader();
        const v = get(id);
        if (!v || !canRead(rd, topo().footprint(id))) throw new ApiError('not_found', `unknown ${path.slice(1, -1)} ${id}`);
        return json(v);
      });
    };
    simple('/rooms', () => [...topo().rooms.keys()], (id) => topo().room(id));
    simple('/walls', () => [...topo().walls.keys()], (id) => topo().wall(id));
    r.on('GET', '/nodes/{id}', async ({ id }) => {
      const rd = await reader();
      const n = topo().node(id);
      if (!n || !canRead(rd, topo().footprint(id))) throw new ApiError('not_found', `unknown node ${id}`);
      return json(n);
    });
    r.on('GET', '/panels/{id}', async ({ id }) => {
      const rd = await reader();
      const p = topo().panel(id);
      if (!p || !canRead(rd, topo().footprint(id))) throw new ApiError('not_found', `unknown panel ${id}`);
      return json(p);
    });
    r.on('GET', '/topology/version', async () => {
      need();
      return json({ generation: topo().generation });
    });

    // state
    r.on('GET', '/state', async () => json(await snapshot(await reader(), url.searchParams)));
    r.on('GET', '/state/stream', async () => {
      const p = need();
      const rd = await readable(ctx, p);
      const scope = stateScope(url.searchParams);
      return sse(p, ['state'], (m) => {
        const d = m.data as Record<string, unknown>;
        const id = (d.output ?? d.node ?? d.panel ?? d.bridge ?? d.wall ?? (d.targets as string[] | undefined)?.[0]) as string;
        if (m.type === 'operation') return true;
        const fp = ctx.topo?.footprint(id) ?? null;
        return canRead(rd, fp) && inScope(scope, fp);
      });
    });
    r.on('GET', '/series', async () => {
      const rd = await reader();
      const q = parseOrThrow(SeriesQuery, queryObject(url));
      const stepMs = Number(q.step.slice(0, -1)) * { s: 1000, m: 60000, h: 3600000 }[q.step.slice(-1) as 's']!;
      const span = new Date(q.to).getTime() - new Date(q.from).getTime();
      if (span <= 0) throw new ApiError('invalid', 'from must be before to');
      if (stepMs < 60000) throw new ApiError('invalid', 'the smallest step is 60s');
      if (span / stepMs > 1440) throw new ApiError('invalid', 'at most 1440 points per series: use a larger step');
      const targets = q.targets.split(',').slice(0, 64);
      const out = [];
      for (const target of targets) {
        if (!canRead(rd, topo().footprint(target))) throw new ApiError('not_found', `unknown target ${target}`);
        const docs = await ctx.store.collection<MetricDoc>('metrics').find({ target, metric: q.metric, t: { $gte: q.from, $lt: q.to } }, { sort: { t: 1 } });
        const buckets = new Map<number, number[]>();
        for (const d of docs) {
          if (d.value === null) continue;
          const b = Math.floor((new Date(d.t).getTime() - new Date(q.from).getTime()) / stepMs);
          buckets.set(b, [...(buckets.get(b) ?? []), d.value]);
        }
        const points: [string, number | null][] = [];
        for (let i = 0; i < Math.ceil(span / stepMs); i++) {
          const vs = buckets.get(i);
          points.push([iso(new Date(new Date(q.from).getTime() + i * stepMs)), vs ? Math.round((vs.reduce((a, b) => a + b, 0) / vs.length) * 100) / 100 : null]);
        }
        out.push({ target, metric: q.metric, points });
      }
      return json(out);
    });

    // schedule and holds
    r.on('GET', '/schedule', async () => {
      const rd = await reader();
      const q = parseOrThrow(ScheduleQuery, queryObject(url));
      const from = q.from ? new Date(q.from) : ctx.clock();
      const to = q.to ? new Date(q.to) : new Date(from.getTime() + 7 * 86400000);
      if (to.getTime() - from.getTime() > 31 * 86400000) throw new ApiError('invalid', 'at most 31 days per call');
      const holds = await ctx.store.collection<import('../derive').HoldDoc>('holds').find({ ended_at: null });
      const rooms = q.room ? [q.room] : [...topo().rooms.keys()];
      const out = [];
      for (const room of rooms) {
        if (!topo().rooms.has(room) || !canRead(rd, topo().footprint(room))) throw new ApiError('not_found', `unknown room ${room}`);
        out.push(...roomTransitions(topo(), room, holds, from, to));
      }
      return json(out.sort((a, b) => a.at.localeCompare(b.at)));
    });
    r.on('GET', '/holds', async () => {
      const rd = await reader();
      const room = url.searchParams.get('room') ?? undefined;
      return json((await hwm.listHolds(room)).filter((h) => canRead(rd, topo().footprint(h.wall))));
    });
    r.on('POST', '/holds', async () => {
      const body = parseOrThrow(HoldRequest, await readJson(req));
      try {
        return json(await hwm.createHold(need(), body), 201);
      } catch (e) {
        throw opError(e);
      }
    });
    r.on('DELETE', '/holds/{id}', async ({ id }) => {
      try {
        await hwm.endHold(need(), id);
      } catch (e) {
        throw opError(e);
      }
      return new Response(null, { status: 204 });
    });

    // operations
    r.on('POST', '/operations', async () => {
      const p = need();
      if (p.kind === 'client' && !p.client.scopes.includes('operations:direct')) throw new ApiError('forbidden', 'clients act only with a person\'s token (operations:delegated) or the operations:direct scope');
      const body = parseOrThrow(OperationRequest, await readJson(req));
      try {
        const { op, existing } = await hwm.ops.create(p, body);
        return json(op, existing || op.preview ? 200 : 202);
      } catch (e) {
        throw opError(e);
      }
    });
    r.on('GET', '/operations/{id}', async ({ id }) => {
      const rd = await reader();
      const op = await hwm.ops.get(id);
      if (!op || !op.targets.every((t) => canRead(rd, ctx.topo?.footprint(t) ?? null))) throw new ApiError('not_found', `unknown operation ${id}`);
      return json(op);
    });
    r.on('GET', '/operations', async () => {
      const rd = await reader();
      const q = list();
      const target = url.searchParams.get('target') ?? undefined;
      const since = url.searchParams.get('since') ?? undefined;
      const page = await hwm.ops.list({ target, since }, q.cursor, q.limit);
      return json({ items: page.items.filter((op) => op.targets.every((t) => canRead(rd, ctx.topo?.footprint(t) ?? null))), next_cursor: page.next_cursor });
    });
    // wall setup: placing machines' screens on a wall against a pattern on the screens (wall-setup.ts)
    const readWall = async (id: string) => {
      const rd = await reader();
      if (!topo().walls.has(id) || !canRead(rd, topo().footprint(id))) throw new ApiError('not_found', `unknown wall ${id}`);
    };
    const setupCall = async <T>(f: () => Promise<T>) => {
      try {
        return await f();
      } catch (e) {
        throw opError(e);
      }
    };
    r.on('GET', '/walls/{id}/mapping', async ({ id }) => {
      await readWall(id);
      return json(await setupCall(() => hwm.setups.mapping(id)));
    });
    r.on('GET', '/walls/{id}/setup', async ({ id }) => {
      await readWall(id);
      const s = await setupCall(() => hwm.setups.get(id));
      if (!s) throw new ApiError('not_found', `wall ${id} is not in setup`);
      return json(s);
    });
    r.on('POST', '/walls/{id}/setup', async ({ id }) => {
      const body = parseOrThrow(WallSetupStart, (await readJson(req)) ?? {});
      return json(await setupCall(() => hwm.setups.start(need(), id, body.from)), 201);
    });
    r.on('PUT', '/walls/{id}/setup', async ({ id }) => {
      const body = parseOrThrow(WallSetupDraft, await readJson(req));
      return json(await setupCall(() => hwm.setups.update(need(), id, body.draft, body.version)));
    });
    r.on('POST', '/walls/{id}/setup/flash', async ({ id }) => {
      const body = parseOrThrow(WallSetupFlash, await readJson(req));
      await setupCall(() => hwm.setups.flash(need(), id, body.node));
      return new Response(null, { status: 204 });
    });
    r.on('POST', '/walls/{id}/setup/save', async ({ id }) => {
      const body = parseOrThrow(z.object({ version: z.int() }), await readJson(req));
      return json(await setupCall(() => hwm.setups.save(need(), id, body.version)));
    });
    r.on('DELETE', '/walls/{id}/setup', async ({ id }) => {
      await setupCall(() => hwm.setups.cancel(need(), id));
      return new Response(null, { status: 204 });
    });

    // configuration: sites, rooms, walls, nodes, policies, rings and models, in MongoDB (configuration.ts)
    type KindId = { kind: string; id: string };
    r.on('GET', '/configuration', async () => json(await setupCall(() => hwm.config.get(need()))));
    r.on('PUT', '/configuration', async () => {
      const body = parseOrThrow(ConfigurationImport, await readJson(req));
      return json(await setupCall(() => hwm.config.import(need(), body.configuration, body.version)));
    });
    r.on('GET', '/configuration/history', async () => json({ items: await setupCall(() => hwm.config.history(need())) }));
    r.on('POST', '/configuration/history/{id}/restore', async ({ id }) => {
      const body = parseOrThrow(z.object({ version: z.int() }), await readJson(req));
      return json(await setupCall(() => hwm.config.restore(need(), Number(id), body.version)));
    });
    r.on('PUT', '/configuration/{kind}', async (p) => {
      const body = parseOrThrow(ConfigurationPut, await readJson(req));
      return json(await setupCall(() => hwm.config.put(need(), (p as unknown as KindId).kind, null, body.object, body.version)));
    });
    r.on('PUT', '/configuration/{kind}/{id}', async (p) => {
      const { kind, id } = p as unknown as KindId;
      const body = parseOrThrow(ConfigurationPut, await readJson(req));
      return json(await setupCall(() => hwm.config.put(need(), kind, id, body.object, body.version)));
    });
    r.on('DELETE', '/configuration/{kind}/{id}', async (p) => {
      const { kind, id } = p as unknown as KindId;
      const version = Number(url.searchParams.get('version'));
      if (!Number.isInteger(version)) throw new ApiError('invalid', 'give the version you read: ?version=');
      return json(await setupCall(() => hwm.config.delete(need(), kind, id, version)));
    });

    // enrolment: machines with a key no node is enrolled with, waiting for an administrator (enrolment.ts)
    r.on('GET', '/enrolments', async () => json({ items: await setupCall(() => hwm.enrolments.list(need())) }));
    r.on('POST', '/enrolments/{id}/approve', async ({ id }) => {
      const body = parseOrThrow(EnrolmentApprove, (await readJson(req)) ?? {});
      return json(await setupCall(() => hwm.enrolments.approve(need(), id, body)), 201);
    });
    r.on('POST', '/enrolments/{id}/refuse', async ({ id }) => json(await setupCall(() => hwm.enrolments.refuse(need(), id))));
    r.on('DELETE', '/enrolments/{id}', async ({ id }) => {
      await setupCall(() => hwm.enrolments.forget(need(), id));
      return new Response(null, { status: 204 });
    });
    r.on('GET', '/machines', async () => json({ items: await setupCall(() => hwm.enrolments.machines(need())) }));
    r.on('DELETE', '/machines/{id}', async ({ id }) => {
      await setupCall(() => hwm.enrolments.unenrol(need(), id));
      return new Response(null, { status: 204 });
    });

    // live frames: the latest picture of each output, from memory (docs/live-frames.md)
    r.on('GET', '/frames', async () => {
      const rd = await reader();
      const q = parseOrThrow(FrameQuery, queryObject(url));
      const items = hwm.frames
        .list()
        .map((e) => hwm.frames.public(e))
        .filter((f) => (!q.wall || f.wall === q.wall) && (!q.node || f.node === q.node) && (!q.output || f.output === q.output))
        .filter((f) => canRead(rd, topo().footprint(f.output)))
        .sort((a, b) => (a.wall ?? '').localeCompare(b.wall ?? '') || (a.r ?? 0) - (b.r ?? 0) || (a.c ?? 0) - (b.c ?? 0) || a.output.localeCompare(b.output));
      return json({ items });
    });
    r.on('GET', '/frames/{id}/image', async ({ id }) => {
      const rd = await reader();
      const q = parseOrThrow(FrameImageQuery, queryObject(url));
      const e = hwm.frames.get(id);
      if (!e || !canRead(rd, topo().footprint(id))) throw new ApiError('not_found', `no frame for output ${id}`);
      // the full image only exists while the output is watched; otherwise the preview is served, and says so
      const v = q.size === 'full' && e.full ? e.full : e;
      const size = v === e ? 'preview' : 'full';
      const etag = `"${size === 'full' ? 'f' : ''}${v.version}"`;
      const headers = { etag, 'cache-control': 'private, no-cache', 'x-frame-size': size, 'x-frame-taken-at': v.taken_at, 'x-frame-checked-at': e.checked_at };
      if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
      return new Response(new Uint8Array(v.data), { headers: { ...headers, 'content-type': v.mime, 'content-length': String(v.data.length) } });
    });
    // watch leases: full-size frames of some outputs for a short, renewable while
    const holderOf = (p: Principal) => (p.kind === 'client' ? `client:${p.client.id}` : `person:${p.person.id}`);
    const ttlMs = (s: number) => s * 1000;
    r.on('POST', '/frames/watches', async () => {
      const p = need();
      const rd = await readable(ctx, p);
      const body = parseOrThrow(FrameWatchRequest, await readJson(req));
      const t = topo();
      let outputs: string[];
      if (body.wall) {
        const w = t.walls.get(body.wall);
        if (!w || !canRead(rd, t.footprint(body.wall))) throw new ApiError('not_found', `unknown wall ${body.wall}`);
        outputs = Object.values(w.positions).filter((o): o is string => !!o && t.nodes.get(t.outputs.get(o)?.node ?? '')?.management === 'supervisor');
      } else {
        outputs = body.outputs!;
        for (const o of outputs) if (!t.outputs.has(o) || !canRead(rd, t.footprint(o))) throw new ApiError('not_found', `unknown output ${o}`);
      }
      if (!outputs.length) throw new ApiError('invalid', 'no outputs with live frames to watch');
      try {
        return json(hwm.frames.watch(holderOf(p), outputs, ttlMs(body.ttl_s)), 201);
      } catch (e) {
        if (e instanceof WatchLimitError) throw new ApiError('rate_limited', e.message, { limit: e.limit, watched: e.watched });
        throw e;
      }
    });
    r.on('PUT', '/frames/watches/{id}', async ({ id }) => {
      const p = need();
      const body = parseOrThrow(FrameWatchRenew, await readJson(req));
      const l = hwm.frames.renew(id, holderOf(p), ttlMs(body.ttl_s));
      if (!l) throw new ApiError('not_found', `no watch ${id}; it may have expired`);
      return json(l);
    });
    r.on('DELETE', '/frames/watches/{id}', async ({ id }) => {
      if (!hwm.frames.end(id, holderOf(need()))) throw new ApiError('not_found', `no watch ${id}`);
      return new Response(null, { status: 204 });
    });
    r.on('GET', '/captures/{id}', async ({ id }) => {
      const rd = await reader();
      const b = await hwm.ops.blob(id);
      if (!b || b.kind !== 'capture' || !canRead(rd, ctx.topo?.footprint(b.readable_footprint) ?? null)) throw new ApiError('not_found', `unknown capture ${id}`);
      return new Response(null, { status: 302, headers: { location: hwm.ops.blobUrl(id) } });
    });
    r.on('GET', '/bundles/{id}', async ({ id }) => {
      const b = await hwm.ops.blob(id);
      if (!b || b.kind !== 'bundle') throw new ApiError('not_found', `unknown bundle ${id}`);
      await needCap('console', ctx.topo?.footprint(b.readable_footprint) ?? null);
      return new Response(null, { status: 302, headers: { location: hwm.ops.blobUrl(id) } });
    });
    r.on('GET', '/blobs/{id}', async ({ id }) => {
      const exp = Number(url.searchParams.get('exp'));
      const sig = url.searchParams.get('sig') ?? '';
      if (!exp || exp * 1000 < ctx.clock().getTime() || sig !== hwm.ops.blobSig(id, exp)) throw new ApiError('forbidden', 'link expired or invalid');
      const b = await hwm.ops.blob(id);
      if (!b) throw new ApiError('not_found', 'gone');
      return new Response(Buffer.from(b.data, 'base64'), { headers: { 'content-type': b.mime, 'cache-control': 'private, max-age=300' } });
    });

    // events
    const eventQuery = async () => {
      const p = need();
      const q = parseOrThrow(EventQuery, queryObject(url));
      const consoleOk = await can(ctx, p, null, { cap: 'console' }, false) || (await consoleInScope(p, q));
      const asked = q.sources?.split(',').map((s) => s.trim()) ?? [];
      if (!consoleOk && asked.some((s) => CONSOLE_SOURCES.includes(s))) throw new ApiError('forbidden', 'page console and exception events need the Engineer role or the console:read scope');
      return { q, filter: eventFilter(q, { console: consoleOk, readable: await readable(ctx, p) }), p };
    };
    const consoleInScope = async (p: Principal, q: z.infer<typeof EventQuery>) => {
      const target = q.output ?? q.node ?? q.wall ?? q.room ?? q.site;
      return target ? can(ctx, p, ctx.topo?.footprint(target) ?? null, { cap: 'console' }, false) : false;
    };
    r.on('GET', '/events', async () => {
      const { q, filter } = await eventQuery();
      return json(await queryEvents(ctx, filter, q.cursor, q.limit ?? 100));
    });
    r.on('GET', '/events/stream', async () => {
      const { filter, p } = await eventQuery();
      return sse(p, ['events'], (m) => matches(m.data, filter));
    });

    // alerts
    r.on('GET', '/alerts', async () => {
      const rd = await reader();
      const q = list();
      const f: Record<string, unknown> = {};
      const state = url.searchParams.get('state');
      if (state) f.state = state;
      const room = url.searchParams.get('room');
      if (room) f.room = room;
      const all = (await alertDocs(hwm).find(f, { sort: { opened_at: -1 } })).filter((a) => a.targets.every((t) => canRead(rd, ctx.topo?.footprint(t) ?? null)));
      return json(paginate(all.map(publicAlert), q.cursor, q.limit));
    });
    r.on('GET', '/alerts/stream', async () => {
      const p = need();
      const rd = await readable(ctx, p);
      return sse(p, ['alerts'], (m) => (m.data as { targets: string[] }).targets.every((t) => canRead(rd, ctx.topo?.footprint(t) ?? null)));
    });
    r.on('POST', '/alerts/{id}/acknowledge', async ({ id }) => {
      const p = need();
      const a = await alertDocs(hwm).get(id);
      if (!a) throw new ApiError('not_found', `unknown alert ${id}`);
      const fps = a.targets.map((t) => ctx.topo?.footprint(t) ?? null);
      for (const fp of fps) {
        if (!(await can(ctx, p, fp, { cap: 'ack_alert' }))) {
          await audit(ctx, p, 'alert.acknowledge', a.targets, 'denied');
          throw new ApiError('forbidden', 'acknowledging needs Operator on the alert\'s targets');
        }
      }
      const by = p.kind === 'person' ? p.person.id : p.client.id;
      const next = (await alertDocs(hwm).patch(id, { acknowledged_by: by }))!;
      await audit(ctx, p, 'alert.acknowledge', a.targets, 'succeeded');
      ctx.bus.publish('alerts', 'alert', publicAlert(next));
      return json(publicAlert(next));
    });

    // people and access
    r.on('GET', '/me', async () => {
      const p = need();
      if (p.kind !== 'person') throw new ApiError('forbidden', '/me is for people');
      return json({ person: publicPerson(p.person), grants: (await activeGrants(ctx, p.person.id)).map(publicGrant) });
    });
    r.on('GET', '/me/allowed-actions', async () => {
      const p = need();
      const t = topo();
      const room = url.searchParams.get('room');
      const wall = url.searchParams.get('wall');
      const ids = new Set<string>();
      const add = (id: string) => {
        const fp = t.footprint(id);
        if (!fp) throw new ApiError('not_found', `unknown target ${id}`);
        ids.add(id);
        for (const x of [...fp.walls, ...fp.nodes, ...fp.outputs, ...fp.panels]) ids.add(x);
      };
      if (wall) add(wall);
      if (room) add(room);
      if (!wall && !room) for (const id of t.rooms.keys()) add(id);
      const out = [];
      for (const id of [...ids].sort()) {
        const fp = t.footprint(id)!;
        const kinds = [];
        for (const k of OperationKind.options) {
          if (!applies(k, fp.kind)) continue;
          if (p.kind === 'client' && !p.client.scopes.includes('operations:direct')) continue;
          if (await can(ctx, p, fp, { kind: k }, false)) kinds.push(k);
        }
        const holds = fp.kind === 'wall' ? await can(ctx, p, t.footprint(t.walls.get(id)!.room), { cap: 'holds' }, false) : false;
        if (kinds.length || holds) out.push({ target: id, kinds, holds });
      }
      return json(out);
    });
    r.on('GET', '/people', async () => {
      await needCap('admin');
      const q = list();
      return json(paginate((await people(ctx).find({}, { sort: { _id: 1 } })).map(publicPerson), q.cursor, q.limit));
    });
    r.on('POST', '/people', async () => {
      const p = await needCap('admin');
      const body = parseOrThrow(PersonRequest, await readJson(req));
      const doc: PersonDoc = { _id: body.id, id: body.id, name: body.name, email: body.email.toLowerCase(), status: 'active', source: 'local', expires_at: body.expires_at, last_seen: null };
      if ((await people(ctx).find({ email: doc.email })).length) throw new ApiError('conflict', 'a person with this email exists');
      if (!(await people(ctx).insert(doc))) throw new ApiError('conflict', `person ${body.id} exists`);
      await audit(ctx, p, 'person.create', [doc.id], 'succeeded');
      return json(publicPerson(doc), 201);
    });
    r.on('PATCH', '/people/{id}', async ({ id }) => {
      const p = await needCap('admin');
      const body = parseOrThrow(PersonPatch, await readJson(req));
      const doc = await people(ctx).patch(id, body);
      if (!doc) throw new ApiError('not_found', `unknown person ${id}`);
      await audit(ctx, p, 'person.update', [id], 'succeeded', { reason: JSON.stringify(body) });
      return json(publicPerson(doc));
    });
    r.on('GET', '/grants', async () => {
      await needCap('admin');
      const q = list();
      const f: Record<string, unknown> = {};
      const person = url.searchParams.get('person');
      if (person) f['subject.id'] = person;
      return json(paginate((await grants(ctx).find(f, { sort: { created_at: -1 } })).map(publicGrant), q.cursor, q.limit));
    });
    r.on('POST', '/grants', async () => {
      const p = await needCap('admin');
      const body = parseOrThrow(GrantRequest, await readJson(req));
      if (!(await people(ctx).get(body.subject.id))) throw new ApiError('not_found', `unknown person ${body.subject.id}`);
      if (body.scope.kind === 'all' ? body.scope.id !== null : !body.scope.id || !topo().footprint(body.scope.id) || topo().kindOf(body.scope.id) !== body.scope.kind)
        throw new ApiError('invalid', 'scope id must name an existing site, room or wall of that kind (null for all)', [{ path: ['scope'], message: 'bad scope' }]);
      if (body.expires_at && body.expires_at <= iso(ctx.clock())) throw new ApiError('invalid', 'expires_at is in the past');
      const id = newId('gr');
      const doc: GrantDoc = { _id: id, id, subject: body.subject, role: body.role, scope: body.scope, granted_by: p.kind === 'person' ? p.person.id : p.client.id, reason: body.reason, created_at: iso(ctx.clock()), expires_at: body.expires_at, last_used: null };
      await grants(ctx).put(doc);
      await audit(ctx, p, 'grant.create', [body.subject.id], 'succeeded', { reason: `${body.role} on ${body.scope.kind}:${body.scope.id ?? '*'} — ${body.reason}` });
      return json(publicGrant(doc), 201);
    });
    r.on('DELETE', '/grants/{id}', async ({ id }) => {
      const p = await needCap('admin');
      const g = await grants(ctx).get(id);
      if (!g) throw new ApiError('not_found', `unknown grant ${id}`);
      await grants(ctx).delete(id);
      await audit(ctx, p, 'grant.delete', [g.subject.id], 'succeeded', { reason: `${g.role} on ${g.scope.kind}:${g.scope.id ?? '*'}` });
      return new Response(null, { status: 204 });
    });
    r.on('GET', '/clients', async () => {
      await needCap('admin');
      const q = list();
      return json(paginate((await clients(ctx).find({}, { sort: { _id: 1 } })).map(publicClient), q.cursor, q.limit));
    });
    r.on('POST', '/clients', async () => {
      const p = await needCap('admin');
      const body = parseOrThrow(ClientRequest, await readJson(req));
      const doc: ClientDoc = { _id: body.id, ...body, active: true };
      if (!(await clients(ctx).insert(doc))) throw new ApiError('conflict', `client ${body.id} exists`);
      await audit(ctx, p, 'client.create', [body.id], 'succeeded', { reason: body.scopes.join(' ') });
      return json(publicClient(doc), 201);
    });
    r.on('PATCH', '/clients/{id}', async ({ id }) => {
      const p = await needCap('admin');
      const body = parseOrThrow(ClientPatch, await readJson(req));
      const doc = await clients(ctx).patch(id, body);
      if (!doc) throw new ApiError('not_found', `unknown client ${id}`);
      await audit(ctx, p, 'client.update', [id], 'succeeded', { reason: JSON.stringify(body) });
      return json(publicClient(doc));
    });
    r.on('GET', '/connections', async () => {
      const p = need();
      const q = list();
      const admin = await can(ctx, p, null, { cap: 'admin' }, false);
      if (p.kind !== 'person' && !admin) throw new ApiError('forbidden', 'connections belong to people');
      const f = admin && url.searchParams.get('all') !== 'false' ? { revoked: false } : { revoked: false, person: p.kind === 'person' ? p.person.id : '' };
      const docs = await connections(ctx).find(f, { sort: { granted_at: -1 } });
      return json(paginate(docs.map(({ id, person, client, granted_at, last_used, refresh_expires_at }) => ({ id, person, client, granted_at, last_used, refresh_expires_at })), q.cursor, q.limit));
    });
    r.on('DELETE', '/connections/{id}', async ({ id }) => {
      const p = need();
      const c = await connections(ctx).get(id);
      if (!c) throw new ApiError('not_found', `unknown connection ${id}`);
      const own = p.kind === 'person' && c.person === p.person.id;
      if (!own && !(await can(ctx, p, null, { cap: 'admin' }))) throw new ApiError('forbidden', 'only the person or an Administrator may revoke a connection');
      await revokeConnection(ctx, id);
      await audit(ctx, p, 'connection.revoke', [c.person, c.client], 'succeeded');
      return new Response(null, { status: 204 });
    });
    r.on('GET', '/audit', async () => {
      await needCap('audit');
      const q = list();
      const f: Record<string, unknown> = {};
      const actor = url.searchParams.get('actor');
      if (actor) f['actor.id'] = actor;
      const target = url.searchParams.get('target');
      if (target) f.targets = target;
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      if (from || to) f.time = { ...(from ? { $gte: from } : {}), ...(to ? { $lt: to } : {}) };
      if (q.cursor) f._id = { $lt: q.cursor };
      const docs = await ctx.store.collection<AuditDoc>('audit').find(f, { sort: { _id: -1 }, limit: q.limit + 1 });
      const items = docs.slice(0, q.limit).map(({ _id, expires_at, ...rest }) => (void _id, void expires_at, rest));
      return json({ items, next_cursor: docs.length > q.limit ? items.at(-1)!.id : null });
    });

    r.on('GET', '/health', () => json({ ok: true }));
    r.on('GET', '/version', () => json({ api: API_VERSION, package: PACKAGE_VERSION, build: ctx.config.build }));
    return r;
  };

  // ── helpers bound to the API ──

  function stateScope(q: URLSearchParams) {
    return { site: q.get('site'), room: q.get('room'), wall: q.get('wall') };
  }
  function inScope(s: ReturnType<typeof stateScope>, fp: ReturnType<NonNullable<typeof ctx.topo>['footprint']> | null) {
    if (!fp) return false;
    if (s.site && !fp.sites.includes(s.site)) return false;
    if (s.room && !fp.rooms.includes(s.room)) return false;
    if (s.wall && !fp.walls.includes(s.wall)) return false;
    return true;
  }

  async function snapshot(rd: Awaited<ReturnType<typeof readable>>, q: URLSearchParams) {
    const t = ctx.topo;
    if (!t) throw new ApiError('unavailable', 'no desired state loaded');
    const scope = stateScope(q);
    const ok = (id: string) => {
      const fp = t.footprint(id);
      return canRead(rd, fp) && inScope(scope, fp);
    };
    const outputs = [];
    for (const id of t.outputs.keys()) if (t.outputs.get(id)!.wall && ok(id)) outputs.push((await outputState(ctx, id))!);
    const nodes = [];
    for (const id of t.nodes.keys()) if (ok(id)) nodes.push((await nodeState(ctx, id))!);
    const panels = [];
    for (const id of t.panels.keys()) if (ok(id)) panels.push((await panelState(ctx, id))!);
    const bridges = [];
    for (const id of t.bridges.keys()) if (!scope.room && !scope.wall && ok(id)) bridges.push((await bridgeState(ctx, id))!);
    const walls = [];
    for (const id of t.walls.keys()) if (ok(id)) walls.push((await wallSummary(ctx, id))!);
    return { outputs, nodes, panels, bridges, walls };
  }

  function sse(p: Principal, topics: string[], filter: (m: { type: string; data: unknown }) => boolean): Response {
    const key = principalKey(p);
    if ((streams.get(key) ?? 0) >= MAX_STREAMS_PER_PRINCIPAL) throw new ApiError('rate_limited', `at most ${MAX_STREAMS_PER_PRINCIPAL} streams per client or person`, undefined, { 'retry-after': '10' });
    streams.set(key, (streams.get(key) ?? 0) + 1);
    let unsubscribe = () => {};
    let ping: ReturnType<typeof setInterval> | null = null;
    const enc = new TextEncoder();
    const lastId = Number(currentReq?.headers.get('last-event-id') ?? NaN);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const write = (s: string) => {
          try {
            controller.enqueue(enc.encode(s));
          } catch {
            /* closed */
          }
        };
        const send = (m: { id: number; type: string; data: unknown }) => write(`id: ${m.id}\nevent: ${m.type}\ndata: ${JSON.stringify(m.data)}\n\n`);
        write(`retry: 3000\n\n`);
        if (!Number.isNaN(lastId)) {
          const missed = ctx.bus.since(lastId);
          if (missed === null) write(`id: ${ctx.bus.lastId}\nevent: reset\ndata: {}\n\n`);
          else for (const m of missed) if (topics.includes(m.topic) && filter(m)) send(m);
        }
        unsubscribe = ctx.bus.subscribe((m) => {
          if (topics.includes(m.topic) && filter(m)) send(m);
        });
        ping = setInterval(() => write(`: ping\n\n`), 15000);
      },
      cancel() {
        unsubscribe();
        if (ping) clearInterval(ping);
        streams.set(key, Math.max(0, (streams.get(key) ?? 1) - 1));
      }
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' } });
  }

  let currentReq: Request | null = null;

  // ── sign-in and OAuth (not under /api/v1) ──
  async function authRoutes(req: Request, url: URL): Promise<Response | null> {
    const path = url.pathname;
    if (path === '/auth/email/start' && req.method === 'POST') {
      const { email } = parseOrThrow(z.object({ email: z.email() }), await readJson(req));
      const code = await startEmailSignIn(ctx, email);
      return ctx.config.dev && code ? json({ dev_code: code }) : new Response(null, { status: 204 });
    }
    if (path === '/auth/email/verify' && req.method === 'POST') {
      const { email, code } = parseOrThrow(z.object({ email: z.email(), code: z.string().regex(/^\d{6}$/) }), await readJson(req));
      const r = await verifyEmailSignIn(ctx, email, code);
      if (!r) {
        await audit(ctx, null, 'signin', [email.toLowerCase()], 'denied');
        throw new ApiError('unauthenticated', 'wrong or expired code');
      }
      await audit(ctx, { kind: 'person', person: r.person, via: 'console', client: null, connection: null }, 'signin', [r.person.id], 'succeeded');
      const secure = url.protocol === 'https:' ? '; Secure' : '';
      return json({ person: publicPerson(r.person), grants: (await activeGrants(ctx, r.person.id)).map(publicGrant) }, 200, { 'set-cookie': `${SESSION_COOKIE}=${r.session}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${secure}` });
    }
    if (path === '/auth/signout' && req.method === 'POST') {
      const s = cookie(req, SESSION_COOKIE);
      if (s) await endSession(ctx, s);
      return new Response(null, { status: 204, headers: { 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` } });
    }
    if (path === '/oauth/authorize') return oauthAuthorize(req, url);
    if (path === '/oauth/token' && req.method === 'POST') {
      const client = await certClient(req);
      const raw = req.headers.get('content-type')?.includes('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(await req.text())) : await readJson(req);
      const body = parseOrThrow(TokenRequest, raw);
      if (body.client_id !== client.id) throw new ApiError('unauthenticated', 'client_id does not match the client certificate');
      const tokens = body.grant_type === 'authorization_code' ? await exchangeCode(ctx, client, body.code, body.redirect_uri, body.code_verifier) : await refreshTokens(ctx, client, body.refresh_token);
      if (!tokens) return json({ error: 'invalid_grant' }, 400);
      return json(tokens);
    }
    if (path === '/oauth/revoke' && req.method === 'POST') {
      await certClient(req);
      const raw = req.headers.get('content-type')?.includes('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(await req.text())) : await readJson(req);
      const { token } = parseOrThrow(z.object({ token: z.string() }), raw);
      await revokeToken(ctx, token);
      return new Response(null, { status: 200 });
    }
    return null;
  }

  async function certClient(req: Request): Promise<ClientDoc> {
    const subject = ctx.config.clientCertHeader ? req.headers.get(ctx.config.clientCertHeader) : null;
    const client = subject ? await clientBySubject(ctx, subject) : null;
    if (!client || !client.active) throw new ApiError('unauthenticated', 'a registered client certificate is required');
    if (!client.scopes.includes('operations:delegated')) throw new ApiError('forbidden', 'this client may not act for people');
    return client;
  }

  function csrf(session: string) {
    return createHmac('sha256', ctx.keys.privateKey.export({ type: 'pkcs8', format: 'der' })).update(`csrf|${session}`).digest('base64url');
  }

  async function oauthAuthorize(req: Request, url: URL): Promise<Response> {
    const params = req.method === 'POST' ? new URLSearchParams(await req.text()) : url.searchParams;
    const q = parseOrThrow(
      z.object({ response_type: z.literal('code'), client_id: z.string(), redirect_uri: z.url(), code_challenge: z.string().min(43).max(128), code_challenge_method: z.literal('S256'), state: z.string().max(512).optional(), decision: z.enum(['approve', 'deny']).optional(), csrf: z.string().optional() }),
      Object.fromEntries(params)
    );
    const client = await clients(ctx).get(q.client_id);
    if (!client || !client.active || !client.redirect_uris.includes(q.redirect_uri)) return new Response('Unknown client or redirect URI', { status: 400 });
    const session = cookie(req, SESSION_COOKIE);
    const person = session ? await personForSession(ctx, session) : null;
    if (!person || !session) {
      const next = `${url.pathname}?${url.searchParams.toString()}`;
      return new Response(null, { status: 302, headers: { location: `${ctx.config.consoleUrl}/sign-in?redirect=${encodeURIComponent(next)}` } });
    }
    const back = new URL(q.redirect_uri);
    if (q.state) back.searchParams.set('state', q.state);
    if (req.method === 'POST') {
      if (q.csrf !== csrf(session)) return new Response('Invalid form', { status: 400 });
      const pr: Principal = { kind: 'person', person, via: 'console', client: null, connection: null };
      if (q.decision !== 'approve') {
        back.searchParams.set('error', 'access_denied');
        await audit(ctx, pr, 'connection.deny', [client.id], 'denied');
        return new Response(null, { status: 302, headers: { location: back.toString() } });
      }
      back.searchParams.set('code', await issueAuthCode(ctx, person.id, client, q.redirect_uri, q.code_challenge));
      await audit(ctx, pr, 'connection.approve', [client.id], 'succeeded');
      return new Response(null, { status: 302, headers: { location: back.toString() } });
    }
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const hidden = [...url.searchParams].map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
    return new Response(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect ${esc(client.id)} — OVE-HWM</title></head>
<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>Connect ${esc(client.id)}</h1>
<p>${esc(client.id)} asks to act in OVE-HWM as <strong>${esc(person.name)}</strong>. It can do only what your own grants allow, and every action is audited as you.</p>
<p>You can revoke this connection at any time under Connections.</p>
<form method="post">${hidden}<input type="hidden" name="csrf" value="${csrf(session)}">
<button name="decision" value="approve">Connect</button> <button name="decision" value="deny">Cancel</button></form></body></html>`,
      { headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } }
    );
  }

  // ── the server ──
  async function fetch(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const rid = requestId();
    const url = new URL(req.url);
    try {
      if (url.pathname === '/device') {
        const remote = server.requestIP(req)?.address ?? 'unknown';
        if (server.upgrade(req, { data: { remote } })) return undefined;
        throw new ApiError('invalid', 'WebSocket upgrade expected');
      }
      const a = await authRoutes(req, url);
      if (a) return a;
      // The controller serves no pages; people who open it in a browser want the console.
      if (url.pathname === '/' && req.method === 'GET') return new Response(null, { status: 302, headers: { location: ctx.config.consoleUrl } });
      const base = `/api/${API_VERSION}`;
      if (!url.pathname.startsWith(base + '/') ) throw new ApiError('not_found', 'no such route');
      const path = url.pathname.slice(base.length);
      if (path === '/health') return json({ ok: true });
      const pr = await principalOf(req);
      if (pr && !limiter.take(principalKey(pr))) throw new ApiError('rate_limited', 'too many requests', undefined, { 'retry-after': '1' });
      currentReq = req;
      const router = createApiRouter(req, url, pr);
      const m = router.match(req.method, path);
      if (m === 'method') throw new ApiError('invalid', `method ${req.method} not allowed here`);
      if (!m) throw new ApiError('not_found', 'no such route');
      const res = await m.h(m.params);
      res.headers.set('x-request-id', rid);
      return res;
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e, rid);
      console.error(`[api ${rid}]`, e);
      return json({ error: { code: 'unavailable', message: 'internal error', request_id: rid } }, 500);
    }
  }
  const createApiRouter = build;

  const websocket = {
    open(ws: ServerWebSocket<WsData>) {
      const ch: RawChannel = { remote: ws.data.remote, viaBridge: null, send: (t) => ws.send(t), close: (r) => ws.close(4000, r.slice(0, 120)) };
      ws.data.handlers = hwm.sessions.attach(ch);
    },
    message(ws: ServerWebSocket<WsData>, msg: string | Buffer) {
      if (typeof msg === 'string') ws.data.handlers?.message(msg);
      else ws.data.handlers?.binary(new Uint8Array(msg));
    },
    close(ws: ServerWebSocket<WsData>) {
      ws.data.handlers?.closed();
    },
    maxPayloadLength: 8 * 1024 * 1024
  };

  return { fetch, websocket };
}

function applies(kind: z.infer<typeof OperationKind>, target: string) {
  const m: Record<string, string[]> = { wake: ['node'], reboot: ['node'], restart_output: ['output'], reload_output: ['output'], identify: ['output', 'wall'], panel_power: ['panel'], panel_input: ['panel'], room_power: ['room'], capture: ['output'], diagnostics_bundle: ['output'] };
  return m[kind]!.includes(target);
}
const publicPerson = (p: PersonDoc) => ({ id: p.id, name: p.name, email: p.email, status: p.status, source: p.source, expires_at: p.expires_at, last_seen: p.last_seen });
const publicGrant = (g: GrantDoc) => ({ id: g.id, subject: g.subject, role: g.role, scope: g.scope, granted_by: g.granted_by, reason: g.reason, created_at: g.created_at, expires_at: g.expires_at, last_used: g.last_used });
const publicClient = (c: ClientDoc) => ({ id: c.id, kind: c.kind, certificate_subject: c.certificate_subject, scopes: c.scopes, owner: c.owner, active: c.active, redirect_uris: c.redirect_uris ?? [] });
void ROLE_KINDS;

export function serve(hwm: Hwm, port: number, hostname = '0.0.0.0') {
  const api = createApi(hwm);
  return Bun.serve<WsData>({ port, hostname, fetch: api.fetch, websocket: api.websocket, idleTimeout: 0 });
}
