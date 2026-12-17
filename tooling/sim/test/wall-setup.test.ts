// Wall setup end to end: a pattern on every screen of the wall's machines, the admin's guesses, save and cancel.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { NodeSpec } from '@ove/spec-schema';
import { startSite, waitFor, type Site } from '../src';

let site: Site;
const viewer = 'viewer@sim.example';

const setup = (method = 'GET', body?: unknown, as = site.admin) => site.api('/walls/sim-wall/setup', { as, method, body });
const spec = async (node: string) => (await site.hwm.nodeSpec(node)) as NodeSpec;
const page = (url: string) => Buffer.from(url.replace(/^data:text\/html;base64,/, '').replace(/#.*$/, ''), 'base64').toString();
const pattern = (url: string) => JSON.parse(/const P = (\{.*?\});/.exec(page(url))![1]!);

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 1 });
  expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id: 'p-viewer', name: 'viewer', email: viewer } })).status).toBe(201);
  expect((await site.api('/grants', { as: site.admin, method: 'POST', body: { subject: { kind: 'person', id: 'p-viewer' }, role: 'viewer', scope: { kind: 'all', id: null }, reason: 'test', expires_at: null } })).status).toBe(201);
});
afterAll(async () => site?.stop());

describe('wall setup', () => {
  test('before any setup, the mapping is the default one', async () => {
    const m = await site.api('/walls/sim-wall/mapping', { as: viewer });
    expect(m.body).toMatchObject({ wall: 'sim-wall', source: 'default', updated_at: null });
    expect(m.body.positions['1:1']).toBe('sim-node-01/DP-1');
    expect((await setup()).status).toBe(404);
  });

  test('only an administrator can start it; the machines get codes and show the pattern', async () => {
    expect((await setup('POST', {}, viewer)).status).toBe(403);
    const s = await setup('POST', {});
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ wall: 'sim-wall', cols: 5, rows: 1, version: 1 });
    expect(s.body.machines.map((m: any) => `${m.code} ${m.node}`)).toEqual(['A1 sim-legacy-01', 'B1 sim-node-01', 'C1 sim-node-02']);
    expect(s.body.machines[1].outputs.map((o: any) => o.connector)).toEqual(['DP-1', 'DP-2']);
    expect(s.body.draft).toEqual((await site.api('/walls/sim-wall/mapping', { as: viewer })).body.positions);
    expect((await setup('POST', {})).status).toBe(409);
    expect((await setup('GET', undefined, viewer)).body.version).toBe(1); // readers can follow along

    const out = (await spec('sim-node-01')).outputs[0]!;
    expect(out.url).toStartWith('data:text/html;base64,');
    expect(pattern(out.url!)).toMatchObject({ cols: 5, rows: 1, c: 1, r: 1, code: 'B1', label: 'sim-node-01 · DP-1', blink: 0 });
    // the screens really show it: the virtual node reports the pattern's URL loaded, with no drift
    await waitFor(async () => {
      const s = await site.api('/state', { as: site.admin });
      const o = s.body.outputs.find((x: any) => x.output === 'sim-node-01/DP-1');
      return o?.browser?.loaded && o.browser.url_matches && o.drift.length === 0;
    }, 8000, 'the pattern on screen');
  }, 15000);

  test('guesses are checked, versioned, and move the pattern', async () => {
    const s = (await setup()).body;
    expect((await setup('PUT', { draft: s.draft, version: 99 })).status).toBe(409);
    expect((await setup('PUT', { draft: { '6:1': 'sim-node-01/DP-1' }, version: s.version })).body.error.details[0].message).toMatch(/outside the 5×1 grid/);
    expect((await setup('PUT', { draft: { '1:1': 'sim-node-01/DP-1', '2:1': 'sim-node-01/DP-1' }, version: s.version })).status).toBe(422);
    expect((await setup('PUT', { draft: { '1:1': 'nope/DP-1' }, version: s.version })).status).toBe(422);
    expect((await setup('PUT', { draft: s.draft, version: s.version }, viewer)).status).toBe(403);

    // swap the two machines, and leave the legacy one out
    const draft = { '1:1': 'sim-node-02/DP-1', '2:1': 'sim-node-02/DP-2', '3:1': 'sim-node-01/DP-1', '4:1': 'sim-node-01/DP-2' };
    const u = await setup('PUT', { draft, version: s.version });
    expect(u.status).toBe(200);
    expect(u.body.version).toBe(s.version + 1);
    expect(pattern((await spec('sim-node-01')).outputs[1]!.url!)).toMatchObject({ c: 4, r: 1 });
    expect((await spec('sim-node-02')).outputs[0]).toMatchObject({ c: 1, r: 1, wall: 'sim-wall', enabled: true });
  });

  test('flash makes one machine blink, and again on each request', async () => {
    expect((await site.api('/walls/sim-wall/setup/flash', { as: site.admin, method: 'POST', body: { node: 'sim-node-02' } })).status).toBe(204);
    const a = (await spec('sim-node-02')).outputs[0]!.url!;
    expect(pattern(a).blink).toBeGreaterThan(0);
    expect(pattern((await spec('sim-node-01')).outputs[0]!.url!).blink).toBe(0);
    await site.api('/walls/sim-wall/setup/flash', { as: site.admin, method: 'POST', body: { node: 'sim-node-02' } });
    expect((await spec('sim-node-02')).outputs[0]!.url).not.toBe(a);
    expect((await site.api('/walls/sim-wall/setup/flash', { as: site.admin, method: 'POST', body: { node: 'nope' } })).status).toBe(404);
  });

  test('saving stores the positions in MongoDB, raises the topology generation and puts content back', async () => {
    const before = (await site.api('/topology/version', { as: viewer })).body.generation;
    const s = (await setup()).body;
    const saved = await site.api('/walls/sim-wall/setup/save', { as: site.admin, method: 'POST', body: { version: s.version } });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ source: 'setup', updated_by: { person: expect.any(String) } });
    expect(saved.body.positions).toEqual(s.draft);
    expect((await setup()).status).toBe(404);
    expect((await site.api('/topology/version', { as: viewer })).body.generation).toBe(before + 1);
    expect(await site.store.collection<any>('wall_mappings').get('sim-wall')).toMatchObject({ positions: s.draft });

    const w = (await site.api('/walls/sim-wall', { as: viewer })).body;
    expect(w.positions.find((p: any) => p.c === 1 && p.r === 1).output).toBe('sim-node-02/DP-1');
    expect(w.positions.find((p: any) => p.c === 5 && p.r === 1).output).toBeNull(); // the legacy machine was left out
    const out = (await spec('sim-node-01')).outputs[0]!;
    expect(out).toMatchObject({ c: 3, r: 1, enabled: true });
    expect(out.url).toBe('https://vizzy.example/wall/?w=sim-wall&c=3&r=1');
    expect((await spec('sim-legacy-01' as never)) ?? null).toBeNull(); // legacy nodes have no node spec
    // a rebuild (a controller restart, a configuration reload) keeps them
    await site.hwm.rebuildTopology();
    expect(site.hwm.ctx.topo!.outputs.get('sim-node-01/DP-1')).toMatchObject({ c: 3, r: 1, wall: 'sim-wall' });
    const audit = await site.api('/audit?limit=20', { as: site.admin });
    expect(audit.body.items.map((a: any) => a.action)).toEqual(expect.arrayContaining(['wall.setup.start', 'wall.setup.save']));
  });

  test('cancelling leaves the saved positions as they were', async () => {
    const s = (await setup('POST', { from: 'empty' })).body;
    expect(s.draft).toEqual({});
    expect((await spec('sim-node-01')).outputs[0]).toMatchObject({ c: null, r: null, enabled: true });
    expect(pattern((await spec('sim-node-01')).outputs[0]!.url!).c).toBeNull(); // "not placed"
    expect((await setup('DELETE')).status).toBe(204);
    expect((await spec('sim-node-01')).outputs[0]).toMatchObject({ c: 3, r: 1, url: 'https://vizzy.example/wall/?w=sim-wall&c=3&r=1' });
    expect((await site.api('/walls/sim-wall/mapping', { as: viewer })).body.source).toBe('setup');
  });
});
