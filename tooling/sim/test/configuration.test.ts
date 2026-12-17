// The configuration in MongoDB: read, edit one object, import whole, refuse invalid or stale changes, restore.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startSite, waitFor, type Site } from '../src';

let site: Site;
const viewer = 'viewer@sim.example';
const conf = (as = site.admin) => site.api('/configuration', { as });
const generation = async () => (await site.api('/topology/version', { as: site.admin })).body.generation as number;

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0 });
  expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id: 'p-viewer', name: 'viewer', email: viewer } })).status).toBe(201);
  expect((await site.api('/grants', { as: site.admin, method: 'POST', body: { subject: { kind: 'person', id: 'p-viewer' }, role: 'viewer', scope: { kind: 'all', id: null }, reason: 'test', expires_at: null } })).status).toBe(201);
});
afterAll(async () => site?.stop());

describe('configuration', () => {
  test('the seeded configuration is version 1, in MongoDB, and only administrators read it', async () => {
    const c = await conf();
    expect(c.status).toBe(200);
    expect(c.body).toMatchObject({ version: 1, updated_by: { person: null, via: 'sim' } });
    expect(c.body.configuration.sites.map((s: any) => s.id)).toEqual(['sim-site']);
    expect(c.body.configuration.nodes.map((n: any) => n.id)).toEqual(['sim-node-01', 'sim-node-02']);
    expect(await site.store.collection('configuration').get('current')).toMatchObject({ version: 1 });
    expect((await conf(viewer)).status).toBe(403);
  });

  test('editing one object stores a new version and rebuilds the topology', async () => {
    const before = await generation();
    const wall = (await conf()).body.configuration.walls[0];
    const r = await site.api('/configuration/walls/sim-wall', { as: site.admin, method: 'PUT', body: { object: { ...wall, name: 'Renamed wall' }, version: 1 } });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(2);
    expect((await site.api('/walls/sim-wall', { as: viewer })).body.name).toBe('Renamed wall');
    expect(await generation()).toBe(before + 1);
    // the nodes keep running from the new generation
    await waitFor(async () => (await site.api('/state', { as: site.admin })).body.nodes.every((n: any) => n.connected && n.drift.length === 0), 5000, 'nodes settled');
    const audit = (await site.api('/audit?limit=20', { as: site.admin })).body.items;
    expect(audit.find((a: any) => a.action === 'configuration.put')).toMatchObject({ targets: ['walls/sim-wall'], outcome: 'succeeded', reason: 'version 2' });
  });

  test('a stale version, an invalid object or a broken reference is refused whole', async () => {
    const c = (await conf()).body;
    const wall = c.configuration.walls[0];
    expect((await site.api('/configuration/walls/sim-wall', { as: site.admin, method: 'PUT', body: { object: wall, version: 1 } })).status).toBe(409);
    const bad = await site.api('/configuration/walls/sim-wall', { as: site.admin, method: 'PUT', body: { object: { ...wall, grid: { cols: 0, rows: 1 } }, version: 2 } });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toMatchObject({ object: 'walls/sim-wall', path: 'grid.cols' });
    // the policy is in use by the wall
    const ref = await site.api('/configuration/policies/wall-default?version=2', { as: site.admin, method: 'DELETE' });
    expect(ref.status).toBe(422);
    expect(ref.body.error.details).toContainEqual({ object: 'walls/sim-wall', path: 'policy', message: 'unknown policy "wall-default"' });
    expect((await site.api('/configuration/walls/other', { as: site.admin, method: 'PUT', body: { object: wall, version: 2 } })).status).toBe(422); // id mismatch
    expect((await site.api('/configuration/wires/x', { as: site.admin, method: 'PUT', body: { object: {}, version: 2 } })).status).toBe(404);
    expect((await site.api('/configuration/walls/sim-wall', { as: viewer, method: 'PUT', body: { object: wall, version: 2 } })).status).toBe(403);
    expect((await conf()).body.version).toBe(2);
  });

  test('images and models are one object each', async () => {
    const c = (await conf()).body;
    const r = await site.api('/configuration/images', { as: site.admin, method: 'PUT', body: { object: { ...c.configuration.images, rollback_after_s: 900 }, version: 2 } });
    expect(r.status).toBe(200);
    expect(r.body.configuration.images.rollback_after_s).toBe(900);
  });

  test('importing replaces it whole; history keeps every version and any can be restored', async () => {
    const c = (await conf()).body;
    const next = { ...c.configuration, rooms: c.configuration.rooms.map((r: any) => ({ ...r, name: 'Imported room' })) };
    const r = await site.api('/configuration', { as: site.admin, method: 'PUT', body: { configuration: next, version: c.version } });
    expect(r.status).toBe(200);
    expect(r.body.version).toBe(4);
    expect((await site.api('/configuration', { as: site.admin, method: 'PUT', body: { configuration: { sites: 'nope' }, version: 4 } })).status).toBe(422);

    const h = (await site.api('/configuration/history', { as: site.admin })).body.items;
    expect(h.map((x: any) => `${x.version} ${x.action} ${x.object}`)).toEqual(['4 import null', '3 put images', '2 put walls/sim-wall', '1 seed null']);
    const back = await site.api('/configuration/history/1/restore', { as: site.admin, method: 'POST', body: { version: 4 } });
    expect(back.status).toBe(200);
    expect(back.body.version).toBe(5);
    expect((await site.api('/walls/sim-wall', { as: viewer })).body.name).toBe('Simulated wall');
  });

  test('a restarted controller loads the stored configuration', async () => {
    await site.hwm.config.load();
    expect(site.hwm.ctx.desired!.revision).toBe('v5');
    expect(site.hwm.ctx.topo!.walls.get('sim-wall')!.name).toBe('Simulated wall');
  });
});
