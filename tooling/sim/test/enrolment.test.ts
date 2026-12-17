// Enrolment end to end: a machine with a key nobody enrolled waits, shows its code, and starts at once when an
// administrator approves it; a re-imaged machine is recognised; refused and forgotten keys; unenrolling.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { enrolmentCode, fingerprint, generateKeys } from '@ove/spec-schema';
import { SimPlatform } from '@ove/supervisor';
import { macFor, makeSupervisor, startSite, waitFor, type Site } from '../src';

let site: Site;
const viewer = 'viewer@sim.example';
const extra: { stop(): void }[] = [];

const list = async (as = site.admin) => (await site.api('/enrolments', { as })).body.items as any[];
const pending = async (node: string) => (await list()).find((e) => e.node === node);
const nodeState = async (node: string) => (await site.api('/state', { as: site.admin })).body.nodes.find((n: any) => n.node === node);

/** Another machine on the site's network, with its own new key. */
function machine(id: string, mac = macFor(id)) {
  const keys = generateKeys();
  const platform = new SimPlatform({ serial: `SN-${id}`, mac, hostname: id, connectors: ['DP-1', 'DP-2'], loadDelayMs: 20 });
  const sup = makeSupervisor({ id, keys, platform, stateDir: join(site.dir, 'extra', `${id}-${crypto.randomUUID()}`) }, `ws://127.0.0.1:${site.bridge.nodePort}/node`, site.controllerKeys.publicKey, null);
  extra.push(sup);
  return { keys, platform, sup, fp: fingerprint(keys.publicKey) };
}

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0, unenrolled: 1 });
  expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id: 'p-viewer', name: 'viewer', email: viewer } })).status).toBe(201);
  expect((await site.api('/grants', { as: site.admin, method: 'POST', body: { subject: { kind: 'person', id: 'p-viewer' }, role: 'viewer', scope: { kind: 'all', id: null }, reason: 'test', expires_at: null } })).status).toBe(201);
});
afterAll(async () => {
  for (const s of extra) s.stop();
  await site?.stop();
});

describe('enrolment', () => {
  test('a machine nobody enrolled waits with its code and what it says about itself', async () => {
    const n = site.nodes.get('sim-node-02')!;
    const fp = fingerprint(n.keys.publicKey);
    await waitFor(async () => (await pending('sim-node-02'))?.connected === true, 5000, 'sim-node-02 waiting');
    const e = await pending('sim-node-02');
    expect(e).toMatchObject({ fingerprint: fp, code: enrolmentCode(fp), status: 'pending', site: 'sim-site', via_bridge: 'sim-bridge', matches: [] });
    expect(e.facts).toMatchObject({ hostname: 'sim-node-02', serial: 'SN-sim-node-02', macs: [macFor('sim-node-02')] });
    expect(e.facts.monitors.map((m: any) => m.connector)).toEqual(['DP-1', 'DP-2']);
    // its screens show the same code
    expect(n.platform.notEnrolledShown).toMatchObject({ node: 'sim-node-02', code: enrolmentCode(fp) });
    expect(n.supervisor.spec).toBeNull();
    // one event when it first asks, not one per attempt
    const ev = (await site.api('/events?limit=100', { as: site.admin })).body.items.filter((x: any) => x.message.includes('asks to be enrolled'));
    expect(ev).toHaveLength(1);
    // only administrators see who is waiting
    expect(await list(viewer)).toEqual([]);
    expect((await site.api(`/enrolments/${fp}/approve`, { as: viewer, method: 'POST', body: {} })).status).toBe(403);
  });

  test('approving starts it at once, keeps it in MongoDB and audits it', async () => {
    const n = site.nodes.get('sim-node-02')!;
    const fp = fingerprint(n.keys.publicKey);
    const before = (await site.api('/topology/version', { as: viewer })).body.generation;
    const r = await site.api(`/enrolments/${fp}/approve`, { as: site.admin, method: 'POST', body: {} });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ node: 'sim-node-02', site: 'sim-site', fingerprint: fp, serial: 'SN-sim-node-02', mac: macFor('sim-node-02'), model: 'render-node-2024', image_ring: 'ring-2' });
    expect(r.body.outputs).toEqual([{ connector: 'DP-1', mode: '1920x1080@60' }, { connector: 'DP-2', mode: '1920x1080@60' }]);
    expect((await site.api('/topology/version', { as: viewer })).body.generation).toBe(before + 1);
    // no reconnect: the waiting session becomes the node's session
    await waitFor(async () => n.supervisor.spec !== null && (await nodeState('sim-node-02'))?.connected === true, 3000, 'sim-node-02 running');
    expect(n.supervisor.spec!.outputs.map((o) => o.output)).toEqual(['sim-node-02/DP-1', 'sim-node-02/DP-2']);
    expect(await list()).toEqual([]);
    expect(await site.store.collection('machines').get('sim-node-02')).toMatchObject({ fingerprint: fp, site: 'sim-site' });
    const machines = (await site.api('/machines', { as: site.admin })).body.items;
    expect(machines.map((m: any) => m.node)).toEqual(['sim-node-02']);
    const audit = (await site.api('/audit?limit=20', { as: site.admin })).body.items;
    expect(audit.find((a: any) => a.action === 'node.enrol' && a.outcome === 'succeeded')).toMatchObject({ targets: ['sim-node-02'] });
    // not on a wall yet: wall setup places it
    const s = await site.api('/walls/sim-wall/setup', { as: site.admin, method: 'POST', body: {} });
    expect(s.body.machines.map((m: any) => m.node)).toContain('sim-node-02');
    expect((await site.api('/walls/sim-wall/setup', { as: site.admin, method: 'DELETE' })).status).toBe(204);
  });

  test('a re-imaged machine is recognised, and gets its new key only as a replacement', async () => {
    const old = site.nodes.get('sim-node-01')!;
    old.supervisor.stop();
    const m = machine('sim-node-01');
    await m.sup.start();
    await waitFor(async () => (await pending('sim-node-01'))?.connected === true, 5000, 'new key waiting');
    expect((await pending('sim-node-01')).matches).toEqual([{ node: 'sim-node-01', by: ['id', 'serial', 'mac'] }]);
    const no = await site.api(`/enrolments/${m.fp}/approve`, { as: site.admin, method: 'POST', body: {} });
    expect(no.status).toBe(409);
    const yes = await site.api(`/enrolments/${m.fp}/approve`, { as: site.admin, method: 'POST', body: { replace: true } });
    expect(yes.status).toBe(201);
    // keeps its configured outputs and its place on the wall
    await waitFor(async () => m.sup.spec !== null && (await nodeState('sim-node-01'))?.connected === true, 3000, 'sim-node-01 back');
    expect(m.sup.spec!.outputs[0]).toMatchObject({ output: 'sim-node-01/DP-1', wall: 'sim-wall', c: 1, r: 1 });
    // the old key no longer opens a session
    old.supervisor.client.start();
    await waitFor(async () => (await pending('sim-node-01'))?.fingerprint === fingerprint(old.keys.publicKey), 5000, 'old key waits again');
    old.supervisor.stop();
    expect((await site.api(`/enrolments/${fingerprint(old.keys.publicKey)}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
  });

  test('a refused machine is turned away; forgetting lets it ask again', async () => {
    const m = machine('stranger', '02:00:00:00:00:99');
    await m.sup.start();
    await waitFor(async () => (await pending('stranger'))?.connected === true, 5000, 'stranger waiting');
    const r = await site.api(`/enrolments/${m.fp}/refuse`, { as: site.admin, method: 'POST' });
    expect(r.body).toMatchObject({ status: 'refused', connected: false });
    await waitFor(async () => m.sup.client.lastReject === 'enrolment refused', 5000, 'turned away on reconnect');
    expect((await pending('stranger')).status).toBe('refused');
    expect((await site.api(`/enrolments/${m.fp}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
    await waitFor(async () => (await pending('stranger'))?.status === 'pending', 40000, 'asks again');
    m.sup.stop();
  }, 45000);

  test('unenrolling closes its session; it waits again', async () => {
    expect((await site.api('/machines/sim-node-02', { as: viewer, method: 'DELETE' })).status).toBe(403);
    expect((await site.api('/machines/sim-node-02', { as: site.admin, method: 'DELETE' })).status).toBe(204);
    expect((await site.api('/machines', { as: site.admin })).body.items.map((m: any) => m.node)).toEqual(['sim-node-01']);
    await waitFor(async () => (await pending('sim-node-02'))?.connected === true, 5000, 'sim-node-02 waiting again');
    expect(site.hwm.ctx.topo!.nodes.has('sim-node-02')).toBe(false);
  });
});
