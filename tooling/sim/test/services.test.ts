// The simulated site against the services in compose.yaml. Runs when they are given:
//   HWM_TEST_MONGO=mongodb://127.0.0.1:27017 HWM_TEST_SMTP=smtp://127.0.0.1:1025 HWM_TEST_MAILPIT=http://127.0.0.1:8025
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { startSite, waitFor, type Site } from '../src';

const mongo = process.env.HWM_TEST_MONGO;
const smtp = process.env.HWM_TEST_SMTP;
const mailpit = process.env.HWM_TEST_MAILPIT;
const enabled = !!(mongo && smtp && mailpit);

/** A database of its own, so tests never empty the one the dev sim uses. */
const dbUrl = (url: string) => url.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)(\/[^?]*)?/, '$1/ove_hwm_test_e2e');

let site: Site;
beforeAll(async () => {
  if (enabled) site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0, storeUrl: dbUrl(mongo!), smtpUrl: smtp });
});
afterAll(async () => site?.stop());

test.skipIf(!enabled)('with MongoDB, the wall loads and state survives in the database', async () => {
  await waitFor(async () => {
    const s = await site.api('/state', { as: site.admin });
    return s.body.nodes.every((n: any) => n.connected && n.spec.observed_generation === n.spec.desired_generation) && s.body.walls[0].outputs_ok === s.body.walls[0].outputs_total;
  }, 15000, 'wall fully loaded');
  const specs = await site.store.collection<{ _id: string }>('specs').find({});
  expect(specs.length).toBeGreaterThanOrEqual(3); // two nodes and the bridge
}, 30000);

test.skipIf(!enabled)('sign-in codes are delivered through SMTP to Mailpit', async () => {
  const start = await fetch(`${site.base}/auth/email/start`, { method: 'POST', body: JSON.stringify({ email: site.admin }), headers: { 'content-type': 'application/json' } });
  const { dev_code } = (await start.json()) as { dev_code: string };
  let found: { ID: string } | undefined;
  await waitFor(async () => {
    const r = await fetch(`${mailpit}/api/v1/search?query=${encodeURIComponent(`to:${site.admin} subject:"sign-in code"`)}`);
    const body = (await r.json()) as { messages: { ID: string }[] };
    for (const m of body.messages) {
      const full = (await (await fetch(`${mailpit}/api/v1/message/${m.ID}`)).json()) as { Text: string };
      if (full.Text.includes(dev_code)) found = m;
    }
    return !!found;
  }, 10000, 'mail in Mailpit');
  const outbox = await site.store.collection<{ _id: string; delivery?: string; to: string[] }>('outbox').find({});
  expect(outbox.some((m) => m.delivery === 'sent' && m.to.includes(site.admin))).toBe(true);
}, 20000);
