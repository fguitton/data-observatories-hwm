// The simulated site with its nodes on real Chrome windows. Opens windows, so it runs only when asked:
//   HWM_TEST_CHROME=1 (the default Chrome for this OS) or HWM_TEST_CHROME=/path/to/chrome
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { DEFAULT_CHROME } from '@ove/supervisor';
import { startSite, waitFor, type Site } from '../src';

const flag = process.env.HWM_TEST_CHROME;
const chrome = flag && flag !== '0' ? (flag === '1' ? DEFAULT_CHROME[process.platform] : flag) : undefined;

let site: Site;
beforeAll(async () => {
  if (chrome) site = await startSite({ nodes: 1, outputsPerNode: 2, legacyNodes: 0, chrome: { path: chrome, contentPort: 0 } });
}, 30000);
afterAll(async () => site?.stop());

test.skipIf(!chrome)('Chrome windows load the wall page, report it, send console telemetry and capture', async () => {
  await waitFor(async () => {
    const s = await site.api('/state', { as: site.admin });
    return s.body.walls[0].outputs_ok === 2 && s.body.nodes[0].drift.length === 0;
  }, 20000, 'both outputs loaded with no drift');
  await waitFor(async () => {
    const ev = await site.api('/events?limit=50', { as: site.admin });
    return ev.body.items.some((e: any) => e.source === 'load' && /\/wall\/\?w=sim-wall&c=2&r=1/.test(e.message));
  }, 10000, 'load event for 2:1');
  const node = [...site.nodes.values()][0]!;
  const cap = await node.desktop!.capture(node.supervisor.spec!.outputs[0]!, 320, 180);
  expect(cap).toMatchObject({ mime: 'image/jpeg', width: 320, height: 180 });
  expect(cap.data.length).toBeGreaterThan(1000);
}, 40000);

test.skipIf(!chrome)('Chrome windows send live frames, and a new one when the page changes', async () => {
  const list = async () => (await site.api('/frames?wall=sim-wall', { as: site.admin })).body.items as any[];
  const first = await waitFor(async () => {
    const items = await list();
    return items.length === 2 ? items : null;
  }, 20000, 'two frames');
  expect(first[0]).toMatchObject({ mime: 'image/jpeg', width: 320, height: 180, stale: false, full: null });
  const cookie = await site.signIn(site.admin);
  const img = await fetch(`${site.base}/api/v1/frames/${encodeURIComponent(first[0].output)}/image`, { headers: { cookie } });
  expect(img.status).toBe(200);
  expect((await img.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  // paint the first window white: the next capture differs enough to be sent
  const node = [...site.nodes.values()][0]!;
  const o = node.supervisor.spec!.outputs[0]!;
  const { b, session } = (node.desktop as any).browser(o);
  await b.cdp.send('Runtime.evaluate', { expression: "document.body.innerHTML='';document.body.style.background='#fff'" }, session);
  const changed = await waitFor(async () => {
    const f = (await list()).find((f) => f.output === first[0].output);
    return f && f.version !== first[0].version ? f : null;
  }, 10000, 'a new frame after the page changed');
  expect(changed.change).toBeGreaterThan(0.1);

  // watching it brings a full-size frame: the window's own pixels (it is drawn at a quarter of the mode, times the
  // screen's pixel ratio), never re-rendered at another size
  const w = await site.api('/frames/watches', { as: site.admin, method: 'POST', body: { outputs: [first[0].output], ttl_s: 10 } });
  expect(w.status).toBe(201);
  const full = await waitFor(async () => (await list()).find((f) => f.output === first[0].output && f.full)?.full, 10000, 'a full frame');
  expect(full.mime).toBe('image/jpeg');
  expect(full.width).toBeGreaterThanOrEqual(480);
  expect(full.width * 9).toBe(full.height * 16);
  const big = await fetch(`${site.base}/api/v1/frames/${encodeURIComponent(first[0].output)}/image?size=full`, { headers: { cookie } });
  expect(big.headers.get('x-frame-size')).toBe('full');
  expect((await site.api(`/frames/watches/${w.body.id}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
}, 60000);
