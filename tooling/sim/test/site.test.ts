// End to end on a simulated site: specs, operations with checks, telemetry, room power, holds, access, OAuth.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { startSite, waitFor, type Site } from '../src';

let site: Site;
const viewer = 'viewer@sim.example';
const operator = 'operator@sim.example';
const engineer = 'engineer@sim.example';

async function person(id: string, email: string, role: string | null, scope = { kind: 'all', id: null as string | null }) {
  expect((await site.api('/people', { as: site.admin, method: 'POST', body: { id, name: id, email } })).status).toBe(201);
  if (role) expect((await site.api('/grants', { as: site.admin, method: 'POST', body: { subject: { kind: 'person', id }, role, scope, reason: 'test grant', expires_at: null } })).status).toBe(201);
}

async function op(body: Record<string, unknown>, as = site.admin) {
  const req = { params: {}, idempotency_key: crypto.randomUUID(), reason: 'end-to-end test', ...body };
  const r = await site.api('/operations', { as, method: 'POST', body: req });
  return r;
}
async function finished(id: string, timeout = 15000) {
  return waitFor(async () => {
    const r = await site.api(`/operations/${id}`, { as: site.admin });
    return ['succeeded', 'failed', 'deadline_exceeded', 'cancelled'].includes(r.body.status) ? r.body : null;
  }, timeout, `operation ${id}`);
}
async function ready() {
  await waitFor(async () => {
    const s = await site.api('/state', { as: site.admin });
    const sup = s.body.nodes.filter((n: any) => !n.legacy);
    return sup.every((n: any) => n.connected && n.spec.observed_generation === n.spec.desired_generation) && s.body.walls[0].outputs_ok === s.body.walls[0].outputs_total;
  }, 15000, 'site ready');
}

beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 1, grace: 'PT1S' });
  await person('p-viewer', viewer, 'viewer');
  await person('p-operator', operator, 'operator', { kind: 'room', id: 'sim-room' });
  await person('p-engineer', engineer, 'engineer');
  await ready();
});
afterAll(async () => site?.stop());

describe('topology and contract', () => {
  test('walls list positions with outputs and panels; topology version is served', async () => {
    const w = await site.api('/walls/sim-wall', { as: viewer });
    expect(w.status).toBe(200);
    expect(w.body.positions[0]).toMatchObject({ c: 1, r: 1, output: 'sim-node-01/DP-1', node: 'sim-node-01', connector: 'DP-1', panel: 'panel-1', panel_model: 'samsung-qm55c' });
    expect((await site.api('/topology/version', { as: viewer })).body.generation).toBe(1);
    expect((await site.api('/nodes/sim-legacy-01', { as: viewer })).body.legacy).toBe(true);
    expect((await site.api('/health')).body).toEqual({ ok: true });
  });
  test('unauthenticated and unknown requests get contract errors', async () => {
    const r = await site.api('/walls');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('unauthenticated');
    expect(r.body.error.request_id).toMatch(/^req-/);
    expect((await site.api('/walls/nope', { as: viewer })).body.error.code).toBe('not_found');
  });
});

describe('operations', () => {
  test('preview lists every output a reboot blanks and executes nothing', async () => {
    const r = await op({ kind: 'reboot', targets: ['sim-node-01'], preview: true });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('preview');
    expect(r.body.affects.outputs).toEqual(['sim-node-01/DP-1', 'sim-node-01/DP-2']);
    expect(r.body.steps.map((s: any) => s.name)).toEqual(['reboot', 'node_connected', 'outputs_loaded']);
    expect(site.nodes.get('sim-node-01')!.platform.events).not.toContain('reboot');
  });

  test('restart_output restarts one screen and checks it loaded', async () => {
    const r = await op({ kind: 'restart_output', targets: ['sim-node-02/DP-1'] });
    expect(r.status).toBe(202);
    const done = await finished(r.body.id);
    expect(done.status).toBe('succeeded');
    expect(done.steps.map((s: any) => `${s.name}:${s.status}`)).toEqual(['restart_output:passed', 'output_loaded:passed']);
    expect(site.nodes.get('sim-node-02')!.platform.events).toContain('restart DP-1');
  });

  test('reboot comes back with a new boot and loaded outputs', async () => {
    const r = await op({ kind: 'reboot', targets: ['sim-node-01'] });
    const done = await finished(r.body.id);
    expect(done.status).toBe('succeeded');
    expect(done.steps.every((s: any) => s.status === 'passed')).toBe(true);
    await ready();
  });

  test('idempotency: same key and body returns the same operation; another body conflicts', async () => {
    const key = crypto.randomUUID();
    const body = { kind: 'reload_output', targets: ['sim-node-01/DP-2'], params: {}, idempotency_key: key, reason: 'idempotency test' };
    const a = await site.api('/operations', { as: site.admin, method: 'POST', body });
    const b = await site.api('/operations', { as: site.admin, method: 'POST', body });
    expect(b.body.id).toBe(a.body.id);
    const c = await site.api('/operations', { as: site.admin, method: 'POST', body: { ...body, targets: ['sim-node-01/DP-1'] } });
    expect(c.status).toBe(409);
    expect(c.body.error.code).toBe('conflict');
    await finished(a.body.id);
  });

  test('schema and target checks', async () => {
    expect((await op({ kind: 'reboot', targets: ['sim-node-01/DP-1'] })).body.error.code).toBe('invalid');
    expect((await op({ kind: 'reboot', targets: ['ghost-node'] })).body.error.code).toBe('not_found');
    expect((await op({ kind: 'execute', targets: ['sim-node-01'] })).status).toBe(422);
    const many = Array.from({ length: 257 }, (_, i) => `n-${i}`);
    expect((await op({ kind: 'reboot', targets: many })).status).toBe(422);
    expect((await op({ kind: 'panel_input', targets: ['panel-1'], params: { input: 'VGA9' } })).body.error.code).toBe('invalid');
  });

  test('capture returns an image through a short-lived link', async () => {
    const r = await op({ kind: 'capture', targets: ['sim-node-01/DP-1'], params: { max_w: 480, max_h: 270 } });
    const done = await finished(r.body.id);
    expect(done.status).toBe('succeeded');
    const cap = done.result.captures[0];
    expect(cap).toMatchObject({ output: 'sim-node-01/DP-1', width: 480, height: 270 });
    const redirect = await site.api(`/captures/${cap.id}`, { as: viewer });
    expect(redirect.status).toBe(302);
    const img = await fetch(site.base + redirect.headers.get('location'));
    expect(img.headers.get('content-type')).toBe('image/png');
    expect((await fetch(site.base + redirect.headers.get('location')!.replace(/sig=[^&]+/, 'sig=forged'))).status).toBe(403);
    // captures are rate-limited per wall
    expect((await op({ kind: 'capture', targets: ['sim-node-01/DP-2'] })).body.error.code).toBe('rate_limited');
  });

  test('a disconnected node is unavailable, not queued', async () => {
    const n = site.nodes.get('sim-node-02')!;
    n.supervisor.client.stop();
    await waitFor(async () => !(await site.api('/state', { as: site.admin })).body.nodes.find((x: any) => x.node === 'sim-node-02').connected);
    const r = await op({ kind: 'reload_output', targets: ['sim-node-02/DP-1'] });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe('unavailable');
    n.supervisor.client.start();
    await ready();
  });
});

describe('telemetry', () => {
  test('console errors, exceptions and crashes reach the store, stamped with position and context', async () => {
    const page = site.nodes.get('sim-node-01')!.platform.page('DP-2');
    page.context({ launchId: 'launch-abc', projectId: 'proj-1', deviceId: 'dev-1' });
    page.log('error', 'Failed to fetch tile https://tiles.example/t/1?token=SECRET123&w=sim-wall');
    page.throw('boom');
    page.crash();
    const ev = await waitFor(async () => {
      const r = await site.api('/events?annotation=vizzy-context.launchId:launch-abc&sources=console,exception,crash', { as: engineer });
      return r.body.items?.length >= 3 ? r.body.items : null;
    }, 10000, 'telemetry in the store');
    const consoleEv = ev.find((e: any) => e.source === 'console');
    expect(consoleEv).toMatchObject({ wall: 'sim-wall', c: 2, r: 1, node: 'sim-node-01', output: 'sim-node-01/DP-2', room: 'sim-room', site: 'sim-site', producer: 'sim-node-01' });
    expect(consoleEv.message).not.toContain('SECRET123');
    expect(consoleEv.message).toContain('w=sim-wall');
    expect(consoleEv.annotations['vizzy-context'].projectId).toBe('proj-1');
    // by position
    const byPos = await site.api('/events?wall=sim-wall&positions=2:1&sources=crash', { as: engineer });
    expect(byPos.body.items.length).toBeGreaterThanOrEqual(1);
  });

  test('page console content needs Engineer or console:read', async () => {
    const r = await site.api('/events?sources=console', { as: viewer });
    expect(r.status).toBe(403);
    const all = await site.api('/events?limit=500', { as: viewer });
    expect(all.body.items.some((e: any) => e.source === 'console' || e.source === 'exception')).toBe(false);
  });

  test('a changed Vizzy deviceId on a position is reported as drift', async () => {
    site.nodes.get('sim-node-01')!.platform.page('DP-2').context({ launchId: 'launch-abc', deviceId: 'dev-2' });
    await waitFor(async () => {
      const s = await site.api('/state?wall=sim-wall', { as: viewer });
      return s.body.outputs.find((o: any) => o.output === 'sim-node-01/DP-2').drift.some((d: any) => d.field === 'vizzy-context.deviceId' && d.observed === 'dev-2');
    }, 5000, 'deviceId drift');
  });

  test('paging returns next_cursor and does not repeat', async () => {
    const a = await site.api('/events?limit=3', { as: site.admin });
    expect(a.body.items.length).toBe(3);
    const b = await site.api(`/events?limit=3&cursor=${a.body.next_cursor}`, { as: site.admin });
    const ids = new Set(a.body.items.map((e: any) => e.id));
    expect(b.body.items.some((e: any) => ids.has(e.id))).toBe(false);
    expect((await site.api('/events?limit=501', { as: site.admin })).status).toBe(422);
  });
});

describe('panels and room power', () => {
  test('room off blanks outputs, switches panels off and nodes off; room on wakes them and restores inputs', async () => {
    const off = await op({ kind: 'room_power', targets: ['sim-room'], params: { power: 'off' } });
    expect(off.status).toBe(202);
    const offDone = await finished(off.body.id, 30000);
    expect(offDone.steps.map((s: any) => `${s.name}:${s.status}`)).toEqual(['blank_outputs:passed', 'panels_off:passed', 'nodes_off:passed']);
    expect(site.mdc.state.panels?.[0]?.power ?? site.mdc.panel(1).power).toBe('off');
    await waitFor(() => [...site.nodes.values()].every((n) => !n.up), 5000, 'nodes off');

    const on = await op({ kind: 'room_power', targets: ['sim-room'], params: { power: 'on' } });
    const onDone = await finished(on.body.id, 30000);
    expect(onDone.steps.map((s: any) => `${s.name}:${s.status}`)).toEqual(['wake_nodes:passed', 'supervisors_reported:passed', 'panels_on:passed', 'panel_inputs:passed']);
    expect(site.mdc.panel(1).power).toBe('on');
    expect(site.mdc.panel(2).power).toBe('on');
    await ready();
  }, 60000);

  test('a manual input change is drift, left alone for the grace period, then restored', async () => {
    // The bridge must have seen the panel confirm its last input command first; until then a difference is its own command settling.
    await waitFor(() => {
      const rt = (site.bridge as any).panels.get('panel-1');
      return rt.matched.input === 'DisplayPort 1' && rt.lastInputAt === 0;
    }, 5000, 'input confirmed');
    site.mdc.panel(1).input = 'HDMI1';
    await waitFor(async () => (await site.api('/state', { as: viewer })).body.panels.find((p: any) => p.panel === 'panel-1').manual_change, 5000, 'manual change seen');
    expect(site.mdc.panel(1).input).toBe('HDMI1');
    await waitFor(() => site.mdc.panel(1).input === 'DisplayPort 1', 8000, 'input restored after grace');
  }, 20000);

  test('operators need Room power for room_power; allowed-actions says so', async () => {
    const r = await op({ kind: 'room_power', targets: ['sim-room'], params: { power: 'off' } }, operator);
    expect(r.status).toBe(403);
    const allowed = await site.api('/me/allowed-actions?wall=sim-wall', { as: operator });
    const out = allowed.body.find((a: any) => a.target === 'sim-node-01/DP-1');
    expect(out.kinds).toContain('restart_output');
    expect(allowed.body.some((a: any) => a.kinds.includes('room_power') || a.kinds.includes('panel_power'))).toBe(false);
    const audit = await site.api('/audit?actor=p-operator', { as: site.admin });
    expect(audit.body.items.some((a: any) => a.action === 'operation.room_power' && a.outcome === 'denied')).toBe(true);
  });
});

describe('schedule and holds', () => {
  test('holds: create, conflict, list, end; viewers may not', async () => {
    const until = new Date(Date.now() + 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    expect((await site.api('/holds', { as: viewer, method: 'POST', body: { wall: 'sim-wall', until, reason: 'evening event' } })).status).toBe(403);
    const h = await site.api('/holds', { as: site.admin, method: 'POST', body: { wall: 'sim-wall', until, reason: 'evening event' } });
    expect(h.status).toBe(201);
    expect((await site.api('/holds', { as: site.admin, method: 'POST', body: { wall: 'sim-wall', until, reason: 'again' } })).status).toBe(409);
    expect((await site.api('/holds?room=sim-room', { as: viewer })).body.map((x: any) => x.id)).toContain(h.body.id);
    expect((await site.api(`/holds/${h.body.id}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
    expect((await site.api('/holds', { as: viewer })).body).toEqual([]);
  });
});

describe('access', () => {
  test('removing a grant takes effect at once', async () => {
    expect((await op({ kind: 'identify', targets: ['sim-wall'], params: { seconds: 5 } }, operator)).status).toBe(202);
    const grants = await site.api('/grants?person=p-operator', { as: site.admin });
    for (const g of grants.body.items) await site.api(`/grants/${g.id}`, { as: site.admin, method: 'DELETE' });
    expect((await op({ kind: 'identify', targets: ['sim-wall'], params: { seconds: 5 } }, operator)).status).toBe(403);
    expect((await site.api('/walls', { as: operator })).body.items).toEqual([]);
  });

  test('suspending a person ends their access', async () => {
    expect((await site.api('/me', { as: viewer })).status).toBe(200);
    await site.api('/people/p-viewer', { as: site.admin, method: 'PATCH', body: { status: 'suspended' } });
    expect((await site.api('/walls', { as: viewer })).body.items).toEqual([]);
    await site.api('/people/p-viewer', { as: site.admin, method: 'PATCH', body: { status: 'active' } });
  });

  test('people, grants and clients are for Administrators only', async () => {
    expect((await site.api('/people', { as: engineer })).status).toBe(403);
    expect((await site.api('/audit', { as: engineer })).status).toBe(200);
    expect((await site.api('/audit', { as: viewer })).status).toBe(403);
  });
});

describe('Vizzy: client certificate reads, person token acts', () => {
  test('connect flow with PKCE, delegated action audited as the person, revocation', async () => {
    const created = await site.api('/clients', { as: site.admin, method: 'POST', body: { id: 'vizzy-staging', kind: 'vizzy', certificate_subject: 'CN=vizzy-staging', scopes: ['facility:read', 'console:read', 'operations:delegated'], owner: site.adminId, redirect_uris: ['https://vizzy.example/facility/callback'] } });
    expect(created.status).toBe(201);
    const cert = { 'x-client-cert-subject': 'CN=vizzy-staging' };
    // reads with the certificate alone
    expect((await site.api('/state?wall=sim-wall', { headers: cert })).status).toBe(200);
    // the certificate alone cannot act
    const direct = await site.api('/operations', { headers: cert, method: 'POST', body: { kind: 'identify', targets: ['sim-wall'], params: {}, idempotency_key: crypto.randomUUID(), reason: 'should fail' } });
    expect(direct.status).toBe(403);

    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: 'vizzy-staging', redirect_uri: 'https://vizzy.example/facility/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' });
    // without a session the person is sent to the console's sign-in page, which brings them back here
    const anon = await fetch(`${site.base}/oauth/authorize?${q}`, { redirect: 'manual' });
    expect(anon.status).toBe(302);
    const signIn = new URL(anon.headers.get('location')!);
    expect(signIn.pathname).toBe('/sign-in');
    expect(signIn.searchParams.get('redirect')).toBe(`/oauth/authorize?${q}`);
    const root = await fetch(`${site.base}/`, { redirect: 'manual' });
    expect(root.status).toBe(302);
    expect(root.headers.get('location')).toBe(new URL(anon.headers.get('location')!).origin);
    const cookie = await site.signIn(engineer);
    const page = await fetch(`${site.base}/oauth/authorize?${q}`, { headers: { cookie } });
    const html = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const approve = await fetch(`${site.base}/oauth/authorize?${q}`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(q), csrf, decision: 'approve' }), redirect: 'manual' });
    const loc = new URL(approve.headers.get('location')!);
    expect(loc.searchParams.get('state')).toBe('xyz');
    const code = loc.searchParams.get('code')!;
    const tok = await fetch(`${site.base}/oauth/token`, { method: 'POST', headers: { ...cert, 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: 'https://vizzy.example/facility/callback', client_id: 'vizzy-staging', code_verifier: verifier }) });
    const tokens = (await tok.json()) as any;
    expect(tokens.expires_in).toBe(900);
    // the code is single-use
    expect((await fetch(`${site.base}/oauth/token`, { method: 'POST', headers: { ...cert, 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: 'https://vizzy.example/facility/callback', client_id: 'vizzy-staging', code_verifier: verifier }) })).status).toBe(400);

    const bearer = { ...cert, authorization: `Bearer ${tokens.access_token}` };
    const me = await site.api('/me', { headers: bearer });
    expect(me.body.person.id).toBe('p-engineer');
    // the token without the issuing client's certificate is refused
    expect((await site.api('/me', { headers: { authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
    // engineers may run a diagnostics bundle, delegated
    const from = new Date(Date.now() - 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const to = new Date(Date.now() + 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const b = await site.api('/operations', { headers: bearer, method: 'POST', body: { kind: 'diagnostics_bundle', targets: ['sim-node-01/DP-2'], params: { from, to }, idempotency_key: crypto.randomUUID(), reason: 'blank screen report' } });
    expect(b.status).toBe(202);
    const done = await finished(b.body.id);
    expect(done.requested_by).toEqual({ person: 'p-engineer', via: 'vizzy-staging' });
    expect(done.result.bundle).toMatch(/^bnd-/);
    const audit = await site.api('/audit?actor=p-engineer', { as: site.admin });
    expect(audit.body.items.find((a: any) => a.action === 'operation.diagnostics_bundle')).toMatchObject({ via: 'delegated', via_client: 'vizzy-staging', outcome: 'allowed' });
    // refresh rotates; revoking the connection takes effect at the next call
    const conns = await site.api('/connections', { as: engineer });
    expect(conns.body.items.length).toBe(1);
    expect((await site.api(`/connections/${conns.body.items[0].id}`, { as: engineer, method: 'DELETE' })).status).toBe(204);
    expect((await site.api('/me', { headers: bearer })).status).toBe(401);
  });
});

describe('legacy adapter', () => {
  test('reconciles the client browser config, reboots through /reboot, never calls a forbidden route', async () => {
    const l = site.legacySims[0]!;
    await waitFor(() => l.sim.state.browserConfig[0] === 'https://vizzy.example/wall/?w=sim-wall&c=5&r=1', 5000, 'legacy browser config');
    const r = await op({ kind: 'reboot', targets: ['sim-legacy-01'] });
    const done = await finished(r.body.id, 20000);
    expect(done.status).toBe('succeeded');
    expect(done.steps.find((s: any) => s.name === 'outputs_loaded').status).toBe('skipped');
    const id = await op({ kind: 'identify', targets: ['sim-legacy-01/DP-1'] });
    const idDone = await finished(id.body.id);
    expect(idDone.steps[0]).toMatchObject({ status: 'skipped', detail: 'legacy node' });
    expect(l.sim.forbidden).toEqual([]);
    const s = await site.api('/state', { as: site.admin });
    expect(s.body.outputs.find((o: any) => o.output === 'sim-legacy-01/DP-1').browser).toBeNull();
  });
});

describe('alerts', () => {
  test('a node offline past the threshold opens an alert; acknowledging is audited; it closes on return', async () => {
    site.hwm.ctx.config.nodeOfflineAfterS = 0;
    const n = site.nodes.get('sim-node-02')!;
    n.supervisor.client.stop();
    await waitFor(async () => !(await site.api('/state', { as: site.admin })).body.nodes.find((x: any) => x.node === 'sim-node-02').connected);
    await new Promise((r) => setTimeout(r, 50));
    const { evaluateAlerts } = await import('@ove/controller');
    await evaluateAlerts(site.hwm);
    const open = await site.api('/alerts?state=open', { as: site.admin });
    const a = open.body.items.find((x: any) => x.rule === 'node_offline' && x.targets[0] === 'sim-node-02');
    expect(a).toBeTruthy();
    expect((await site.api(`/alerts/${a.id}/acknowledge`, { as: viewer, method: 'POST' })).status).toBe(403);
    expect((await site.api(`/alerts/${a.id}/acknowledge`, { as: site.admin, method: 'POST' })).body.acknowledged_by).toBe(site.adminId);
    const mail = await site.store.collection<any>('outbox').find({});
    expect(mail.some((m) => m.subject.includes('node_offline'))).toBe(true);
    n.supervisor.client.start();
    await ready();
    await evaluateAlerts(site.hwm);
    expect((await site.api(`/alerts?state=closed`, { as: site.admin })).body.items.some((x: any) => x.id === a.id)).toBe(true);
  });
});

describe('series', () => {
  test('temperature series per node', async () => {
    const from = new Date(Date.now() - 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const to = new Date(Date.now() + 60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const r = await site.api(`/series?targets=sim-node-01,panel-1&metric=temp_c&from=${from}&to=${to}&step=60s`, { as: viewer });
    expect(r.status).toBe(200);
    expect(r.body[0].points.some((p: any) => p[1] === 55)).toBe(true);
    expect((await site.api(`/series?targets=sim-node-01&metric=temp_c&from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z&step=60s`, { as: viewer })).status).toBe(422);
  });
});
