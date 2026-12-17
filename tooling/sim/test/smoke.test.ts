import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startSite, waitFor, type Site } from '../src';

let site: Site;
beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 1 });
});
afterAll(async () => site?.stop());

test('nodes receive signed specs, acknowledge them and load every output', async () => {
  await waitFor(async () => {
    const s = await site.api('/state', { as: site.admin });
    const nodes = s.body.nodes.filter((n: any) => !n.legacy);
    return nodes.length === 2 && nodes.every((n: any) => n.connected && n.spec.observed_generation === n.spec.desired_generation) && s.body.walls[0].outputs_ok === s.body.walls[0].outputs_total;
  }, 10000, 'wall fully loaded');
  const s = await site.api('/state', { as: site.admin });
  expect(s.body.walls[0].outputs_total).toBe(5);
  expect(s.body.nodes.find((n: any) => n.legacy).legacy).toBe(true);
});
