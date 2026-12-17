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
async function image(etag?: string) {
  const cookie = await site.signIn(site.admin);
  return fetch(`${site.base}/api/v1/frames/${enc}/image`, { headers: { cookie, ...(etag ? { 'if-none-match': etag } : {}) } });
}

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0, config: { frameStaleAfterMs: 3000 } });
  await waitFor(async () => (await site.api('/frames', { as: site.admin })).body.items.length === 4, 15000, 'four frames');
});
afterAll(async () => site?.stop());

describe('live frames', () => {
  test('every output has a frame placed on the wall', async () => {
    const r = await site.api('/frames?wall=sim-wall', { as: site.admin });
    expect(r.body.items.map((f: any) => `${f.c}:${f.r} ${f.output}`)).toEqual(['1:1 sim-node-01/DP-1', '2:1 sim-node-01/DP-2', '3:1 sim-node-02/DP-1', '4:1 sim-node-02/DP-2']);
    expect(r.body.items[0]).toMatchObject({ node: 'sim-node-01', wall: 'sim-wall', mime: 'image/png', width: 96, height: 54, stale: false });
  });

  test('the image is served from memory with an ETag; the same version revalidates to 304', async () => {
    const f = await frame();
    const r = await image();
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('etag')).toBe(`"${f.version}"`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect([...bytes.subarray(1, 4)].map((b) => String.fromCharCode(b)).join('')).toBe('PNG');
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
