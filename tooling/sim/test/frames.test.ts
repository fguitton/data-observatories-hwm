// Live frames end to end: supervisors send a frame when the screen changes, the controller keeps the latest in memory.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startSite, waitFor, type Site } from '../src';

let site: Site;
const out = 'sim-node-01/DP-1';
const enc = encodeURIComponent(out);

async function frame(o = out) {
  const r = await site.api(`/frames?output=${encodeURIComponent(o)}`, { as: site.admin });
  return r.body.items[0] ?? null;
}
async function image(etag?: string, size = 'preview') {
  const cookie = await site.signIn(site.admin);
  return fetch(`${site.base}/api/v1/frames/${enc}/image?size=${size}`, { headers: { cookie, ...(etag ? { 'if-none-match': etag } : {}) } });
}
async function person(id: string, email: string, role: string | null) {
  expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id, name: id, email } })).status).toBe(201);
  if (role) expect((await site.api('/grants', { as: site.admin, method: 'POST', body: { subject: { kind: 'person', id }, role, scope: { kind: 'all', id: null }, reason: 'test grant', expires_at: null } })).status).toBe(201);
}
const watches = (sup: unknown) => (sup as { watches: Map<string, number> }).watches;

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0, config: { frameStaleAfterMs: 3000, frameWatchMax: 3 } });
  site.hwm.frames.fullGraceMs = 300;
  await waitFor(async () => (await site.api('/frames', { as: site.admin })).body.items.length === 4, 15000, 'four frames');
  // a screen still loading sends a black frame, then its page: wait until no frame changes for a while
  const versions = async () => JSON.stringify((await site.api('/frames', { as: site.admin })).body.items.map((f: any) => f.version));
  let last = '';
  await waitFor(async () => {
    await Bun.sleep(500);
    const v = await versions();
    const steady = v === last;
    last = v;
    return steady;
  }, 15000, 'steady frames');
});
afterAll(async () => site?.stop());

describe('live frames', () => {
  test('every output has a frame placed on the wall', async () => {
    const r = await site.api('/frames?wall=sim-wall', { as: site.admin });
    expect(r.body.items.map((f: any) => `${f.c}:${f.r} ${f.output}`)).toEqual(['1:1 sim-node-01/DP-1', '2:1 sim-node-01/DP-2', '3:1 sim-node-02/DP-1', '4:1 sim-node-02/DP-2']);
    expect(r.body.items[0]).toMatchObject({ node: 'sim-node-01', wall: 'sim-wall', mime: 'image/jpeg', width: 320, height: 180, stale: false, full: null });
  });

  test('the image is served from memory with an ETag; the same version revalidates to 304', async () => {
    const f = await frame();
    const r = await image();
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/jpeg');
    expect(r.headers.get('etag')).toBe(`"${f.version}"`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xd8]); // JPEG start of image
    const again = await image(r.headers.get('etag')!);
    expect(again.status).toBe(304);
  });

  test('a screen that does not change is confirmed, not sent again', async () => {
    const f = await frame();
    const later = await waitFor(async () => {
      const g = await frame();
      return g.checked_at > f.checked_at ? g : null;
    }, 5000, 'a confirmation');
    expect(later.version).toBe(f.version);
    expect(later.taken_at).toBe(f.taken_at);
  });

  test('a screen that changes sends a new frame with a new version', async () => {
    const f = await frame();
    site.nodes.get('sim-node-01')!.platform.frameTint = 'changed';
    const g = await waitFor(async () => {
      const g = await frame();
      return g.version !== f.version ? g : null;
    }, 5000, 'a new frame');
    expect(g.change).toBeGreaterThan(0);
    expect((await image(`"${f.version}"`)).status).toBe(200);
    // the other node's screens did not change
    const other = await frame('sim-node-02/DP-1');
    expect(other.taken_at < g.taken_at).toBe(true);
  });

  test('people who cannot read the wall see no frames', async () => {
    expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id: 'p-none', name: 'none', email: 'none@sim.example' } })).status).toBe(201);
    expect((await site.api('/frames', { as: 'none@sim.example' })).body.items).toEqual([]);
    const cookie = await site.signIn('none@sim.example');
    expect((await fetch(`${site.base}/api/v1/frames/${enc}/image`, { headers: { cookie } })).status).toBe(404);
  });

  test('watching an output brings full-size frames, through the bridge, until the watch ends', async () => {
    const before = await image(undefined, 'full');
    expect(before.headers.get('x-frame-size')).toBe('preview'); // not watched: the preview is served
    const w = await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: [out], ttl_s: 30 } });
    expect(w.status).toBe(201);
    expect(w.body.outputs).toEqual([out]);
    const f = await waitFor(async () => {
      const f = await frame();
      return f.full ? f : null;
    }, 5000, 'a full frame');
    expect(f.full).toMatchObject({ width: 480, height: 270, mime: 'image/jpeg' }); // the virtual screen's own size
    expect(Date.parse(f.watched_until)).toBe(Date.parse(w.body.expires_at));
    const img = await image(undefined, 'full');
    expect(img.status).toBe(200);
    expect(img.headers.get('x-frame-size')).toBe('full');
    expect(img.headers.get('etag')).toBe(`"f${f.full.version}"`);
    expect((await img.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect((await image(`"f${f.full.version}"`, 'full')).status).toBe(304);
    // only the watched output gets full frames
    expect((await frame('sim-node-01/DP-2')).full).toBeNull();
    expect([...watches(site.nodes.get('sim-node-01')!.supervisor).keys()]).toEqual([out]);

    // a changed screen sends a new full frame too
    site.nodes.get('sim-node-01')!.platform.frameTint = 'watched';
    await waitFor(async () => ((await frame()).full?.version ?? 0) > f.full.version, 5000, 'a new full frame');

    expect((await site.api(`/frames/watches/${w.body.id}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
    await waitFor(() => watches(site.nodes.get('sim-node-01')!.supervisor).size === 0, 3000, 'the node to stop watching');
    await Bun.sleep(400); // past the grace period
    const g = await frame();
    expect(g.full).toBeNull();
    expect(g.watched_until).toBeNull();
    expect((await image(undefined, 'full')).headers.get('x-frame-size')).toBe('preview');
  }, 20000);

  test('leases renew, expire on their own, belong to their holder, and a reconnecting node learns them again', async () => {
    const w = await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: [out], ttl_s: 1 } });
    const renewed = await site.api(`/frames/watches/${w.body.id}`, { as: site.admin, method: 'PUT', body: { ttl_s: 2 } });
    expect(renewed.status).toBe(200);
    expect(Date.parse(renewed.body.expires_at)).toBeGreaterThan(Date.parse(w.body.expires_at));
    await person('p-viewer', 'viewer@sim.example', 'viewer');
    expect((await site.api(`/frames/watches/${w.body.id}`, { as: 'viewer@sim.example', method: 'PUT', body: { ttl_s: 2 } })).status).toBe(404);
    expect((await site.api(`/frames/watches/${w.body.id}`, { as: 'viewer@sim.example', method: 'DELETE' })).status).toBe(404);

    const sup = site.nodes.get('sim-node-01')!.supervisor;
    sup.client.reconnect();
    await waitFor(() => sup.client.connected && watches(sup).has(out), 5000, 'watches sent again after reconnect');

    // no renewal: the lease runs out, the node stops by itself, and the full image goes after the grace period
    await waitFor(async () => (await frame()).watched_until === null, 4000, 'the lease to expire');
    await Bun.sleep(400);
    expect((await frame()).full).toBeNull();
    expect((await site.api(`/frames/watches/${w.body.id}`, { as: site.admin, method: 'PUT', body: { ttl_s: 2 } })).status).toBe(404);
  }, 20000);

  test('watching is capped across all watchers, and needs read access', async () => {
    const wall = await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { wall: 'sim-wall', ttl_s: 5 } });
    expect(wall.status).toBe(429); // four outputs, limit three
    expect(wall.body.error.details).toEqual({ limit: 3, watched: 4 });
    const a = await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: ['sim-node-01/DP-1', 'sim-node-01/DP-2'], ttl_s: 5 } });
    expect(a.status).toBe(201);
    expect((await site.api('/frames/watches', { as: 'viewer@sim.example', method: 'POST', body: { outputs: ['sim-node-01/DP-1', 'sim-node-02/DP-1'], ttl_s: 5 } })).status).toBe(201); // overlaps: three in all
    expect((await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: ['sim-node-02/DP-2'], ttl_s: 5 } })).status).toBe(429);
    expect((await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: ['nope/DP-1'], ttl_s: 5 } })).status).toBe(404);
    expect((await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: [out], wall: 'sim-wall' } })).status).toBe(422);
    await person('p-none2', 'none2@sim.example', null);
    expect((await site.api('/frames/watches', { as: 'none2@sim.example', method: 'POST', body: { outputs: [out], ttl_s: 5 } })).status).toBe(404);
    expect((await site.api(`/frames/watches/${a.body.id}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
  });

  test('a node that goes away leaves its last frame, marked stale', async () => {
    const n = site.nodes.get('sim-node-02')!;
    n.supervisor.stop();
    const f = await waitFor(async () => {
      const f = await frame('sim-node-02/DP-1');
      return f.stale ? f : null;
    }, 8000, 'a stale frame');
    expect(f.version).toBeGreaterThan(0);
    expect((await frame()).stale).toBe(false);
  });
});
