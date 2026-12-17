import { afterEach, describe, expect, test } from 'bun:test';
import { FORBIDDEN_ROUTES, startLegacyClientSim, type LegacyClientSim } from '../src/index.ts';

const KEY = 'legacy-test-key';
let sim: LegacyClientSim | undefined;

afterEach(async () => {
  await sim?.close();
  sim = undefined;
});

const call = (s: LegacyClientSim, method: string, path: string, body?: unknown, key: string | null = KEY) =>
  fetch(`${s.url}${path}`, {
    method,
    headers: { ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

describe('legacy client simulator', () => {
  test('listens on 127.0.0.1 under /api/v1', async () => {
    sim = await startLegacyClientSim({ key: KEY });
    expect(sim.url).toBe(`http://127.0.0.1:${sim.port}/api/v1`);
    const res = await call(sim, 'GET', '/status');
    expect(res.status).toBe(200);
    expect(await res.json()).toBe('on');
  });

  test('requires the bearer key', async () => {
    sim = await startLegacyClientSim({ key: KEY });
    expect((await call(sim, 'GET', '/status', undefined, null)).status).toBe(401);
    const bad = await call(sim, 'GET', '/status', undefined, 'wrong');
    expect(bad.status).toBe(401);
    expect(await bad.json()).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(sim.calls.map((c) => c.auth)).toEqual([null, 'Bearer wrong']);
  });

  test('GET /info returns systeminformation shapes per type', async () => {
    sim = await startLegacyClientSim({ key: KEY });
    const general = (await (await call(sim, 'GET', '/info')).json()) as { type: string; time: { uptime: number } };
    expect(general.type).toBe('general');
    expect(typeof general.time.uptime).toBe('number');
    const cpu = (await (await call(sim, 'GET', '/info?type=cpu')).json()) as { temperature: { main: number } };
    expect(cpu.temperature.main).toBeNumber();
    const mem = (await (await call(sim, 'GET', '/info?type=memory')).json()) as { memory: { total: number; used: number } };
    expect(mem.memory.total).toBeGreaterThan(mem.memory.used);
    const load = (await (await call(sim, 'GET', '/info?type=processes')).json()) as { currentLoad: { currentLoad: number } };
    expect(load.currentLoad.currentLoad).toBeNumber();
    sim.state.info.cpu = { type: 'cpu', temperature: { main: null } };
    expect(await (await call(sim, 'GET', '/info?type=cpu')).json()).toEqual({ type: 'cpu', temperature: { main: null } });
  });

  test('browser config, open, list, reload, close', async () => {
    sim = await startLegacyClientSim({ key: KEY, displays: [0, 1] });
    expect(await (await call(sim, 'GET', '/browsers/config')).json()).toEqual([]);
    expect(await (await call(sim, 'GET', '/browsers')).json()).toEqual({});

    const cfg = ['https://vizzy.example/wall/?w=obs&c=1&r=1', 'https://vizzy.example/wall/?w=obs&c=2&r=1'];
    expect((await call(sim, 'POST', '/browsers/config', { config: 'nope' })).status).toBe(400);
    expect(await (await call(sim, 'POST', '/browsers/config', { config: cfg })).json()).toBe(true);
    expect(await (await call(sim, 'GET', '/browsers/config')).json()).toEqual(cfg);

    const ids = (await (await call(sim, 'POST', '/browsers')).json()) as number[];
    expect(ids).toHaveLength(2);
    const browsers = (await (await call(sim, 'GET', '/browsers')).json()) as Record<string, { displayId: number; url: string }>;
    expect(browsers[String(ids[1])]).toEqual({ displayId: 1, url: cfg[1]! });
    expect(sim.state.browsers.map((b) => b.displayId)).toEqual([0, 1]);

    expect(await (await call(sim, 'POST', `/browsers/${ids[0]}/reload`)).json()).toBe(true);
    expect((await call(sim, 'POST', '/browsers/999/reload')).status).toBe(500);

    expect(await (await call(sim, 'DELETE', '/browsers')).json()).toBe(true);
    expect(sim.state.browsers).toEqual([]);
  });

  test('opens browsers from an initial config at start', async () => {
    sim = await startLegacyClientSim({ key: KEY, displays: [0], browserConfig: ['https://a.example/'] });
    expect(sim.state.browsers).toEqual([{ browserId: 1, displayId: 0, url: 'https://a.example/' }]);
  });

  test('POST /screenshot returns PNG data URLs', async () => {
    sim = await startLegacyClientSim({ key: KEY, displays: [0, 1] });
    const shots = (await (await call(sim, 'POST', '/screenshot', { method: 'response', screens: [0, 1] })).json()) as string[];
    expect(shots).toHaveLength(2);
    expect(shots[0]!.startsWith('data:image/png;base64,')).toBe(true);
    const png = Buffer.from(shots[0]!.split(',')[1]!, 'base64');
    expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
    expect((await call(sim, 'POST', '/screenshot', { method: 'response', screens: [5] })).status).toBe(500);
    expect((await call(sim, 'POST', '/screenshot', {})).status).toBe(400);
  });

  test('a down node does not answer within 3 s', async () => {
    sim = await startLegacyClientSim({ key: KEY, hold_ms: 4000 });
    sim.state.up = false;
    const started = Date.now();
    const res = await fetch(`${sim.url}/status`, { headers: { authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(3000) }).catch((e: Error) => e);
    expect(res).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  }, 10_000);

  test('POST /reboot goes down for reboot_ms then back up with browsers reopened', async () => {
    sim = await startLegacyClientSim({ key: KEY, reboot_ms: 300, hold_ms: 200, browserConfig: ['https://a.example/'] });
    expect(await (await call(sim, 'POST', '/reboot')).json()).toBe(true);
    await Bun.sleep(50);
    expect(sim.state.up).toBe(false);
    expect(sim.state.rebooting).toBe(true);
    expect((await call(sim, 'GET', '/status')).status).not.toBe(200);
    await Bun.sleep(400);
    expect(sim.state.up).toBe(true);
    expect(sim.state.rebooting).toBe(false);
    expect((await call(sim, 'GET', '/status')).status).toBe(200);
    expect(sim.state.browsers).toHaveLength(1);
  });

  test('never-called routes are recorded and answered 410, even without auth', async () => {
    sim = await startLegacyClientSim({ key: KEY });
    const hits: [string, string][] = [
      ['POST', '/execute'],
      ['POST', '/shutdown'],
      ['POST', '/start'],
      ['POST', '/volume'],
      ['POST', '/source'],
      ['POST', '/mute'],
      ['POST', '/unmute'],
      ['POST', '/audio/mute'],
      ['POST', '/audio/unmute'],
      ['POST', '/video/mute'],
      ['POST', '/video/unmute'],
      ['GET', '/reconciliation/state'],
      ['GET', '/live'],
      ['POST', '/register']
    ];
    for (const [m, p] of hits) expect((await call(sim, m, p)).status).toBe(410);
    expect((await call(sim, 'POST', '/pair', undefined, null)).status).toBe(410);
    expect(sim.forbidden).toHaveLength(hits.length + 1);
    expect(sim.forbidden[0]).toEqual({ method: 'POST', path: '/execute' });
  });

  test('forbidden list does not catch the mapped routes', () => {
    const mapped = ['/status', '/info', '/browsers', '/browsers/config', '/browsers/3/reload', '/browsers/reload', '/reboot', '/screenshot'];
    for (const p of mapped) expect(FORBIDDEN_ROUTES.some((r) => r.pattern.test(p))).toBe(false);
  });

  test('unknown routes are 404', async () => {
    sim = await startLegacyClientSim({ key: KEY });
    expect((await call(sim, 'GET', '/nope')).status).toBe(404);
  });
});
