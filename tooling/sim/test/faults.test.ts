// Fault tests: tampering, cold starts without a controller, unknown devices, the bridge alone, forged telemetry.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from '@ove/bridge';
import { sim as driverSim } from '@ove/drivers';
import { authPayload, canonicalJson, DeviceClient, enrolmentCode, exportPublicPem, generateKeys, signBytes, signDocument, type BridgeSpec } from '@ove/spec-schema';
import { SimPlatform } from '@ove/supervisor';
import { makeSupervisor, startSite, waitFor, type Site } from '../src';

let site: Site;
beforeAll(async () => {
  site = await startSite({ nodes: 2, outputsPerNode: 2, legacyNodes: 0 });
  await waitFor(async () => (await site.api('/state', { as: site.admin })).body.walls[0].outputs_ok === 4, 10000, 'ready');
});
afterAll(async () => site?.stop());

describe('nodes', () => {
  test('with the controller gone, a node restarts every output from its cached spec', async () => {
    const n = site.nodes.get('sim-node-01')!;
    n.supervisor.stop();
    const platform = new SimPlatform({ serial: 'x', mac: '02:00:00:00:00:01', connectors: ['DP-1', 'DP-2'], loadDelayMs: 5 });
    const cold = makeSupervisor({ id: n.id, keys: n.keys, platform, stateDir: n.stateDir }, 'ws://127.0.0.1:1/node', site.controllerKeys.publicKey, null);
    await cold.start();
    await waitFor(() => [...platform.outs.values()].every((o) => o.loaded), 2000, 'outputs from cache');
    expect(platform.outs.get('DP-1')!.url).toBe('https://vizzy.example/wall/?w=sim-wall&c=1&r=1');
    expect(platform.notEnrolledShown).toBeNull();
    cold.stop();
    n.supervisor = makeSupervisor({ ...n, platform: n.platform }, `ws://127.0.0.1:${site.bridge.nodePort}/node`, site.controllerKeys.publicKey, null);
    await n.supervisor.start();
  });

  test('a node with no cached spec shows Not enrolled with its code, and an unenrolled key waits for enrolment', async () => {
    const keys = generateKeys();
    const platform = new SimPlatform({ serial: 'SN-NEW', mac: '02:00:00:00:00:99', connectors: ['DP-1'] });
    const s = makeSupervisor({ id: 'sim-node-01', keys, platform, stateDir: mkdtempSync(join(tmpdir(), 'ove-ne-')) }, `ws://127.0.0.1:${site.controller.port}/device`, site.controllerKeys.publicKey, null);
    await s.start();
    expect(platform.notEnrolledShown).toMatchObject({ serial: 'SN-NEW', fingerprint: s.fingerprint, code: enrolmentCode(s.fingerprint) });
    await waitFor(() => s.client.lastReject === 'not enrolled', 3000, 'rejection');
    expect([...platform.outs.values()].every((o) => !o.running)).toBe(true);
    s.stop();
    const ev = await site.api('/events?text=asks%20to%20be%20enrolled', { as: site.admin });
    expect(ev.body.items.length).toBeGreaterThan(0);
    expect((await site.api(`/enrolments/${s.fingerprint}`, { as: site.admin, method: 'DELETE' })).status).toBe(204);
  });

  test('a tampered spec is rejected, reported, and never cached', async () => {
    const n = site.nodes.get('sim-node-02')!;
    const before = n.supervisor.spec!;
    const tampered = { ...before, generation: before.generation + 1, outputs: before.outputs.map((o) => ({ ...o, url: 'https://evil.example/' })) };
    const sent: unknown[] = [];
    const orig = n.supervisor.client.send.bind(n.supervisor.client);
    n.supervisor.client.send = (m) => (sent.push(m), orig(m));
    (n.supervisor as any).onMessage({ type: 'node_spec', spec: tampered });
    await waitFor(() => sent.some((m: any) => m.type === 'ack'), 2000, 'ack');
    expect(sent.find((m: any) => m.type === 'ack')).toMatchObject({ fields: [{ field: 'signature', status: 'failed' }] });
    expect(n.supervisor.spec!.generation).toBe(before.generation);
    expect(n.platform.outs.get('DP-1')!.url).not.toContain('evil');
    n.supervisor.client.send = orig;
  });

  test('a spec that fails to apply is reported per field and the previous stays last-known-good', async () => {
    const n = site.nodes.get('sim-node-02')!;
    const gen = n.supervisor.spec!.generation;
    n.platform.failApply.add('outputs.DP-2');
    // take DP-1 out of service through a runtime override so a new generation is derived
    await site.store.collection<any>('overrides').put({ _id: 'oos-test', kind: 'out_of_service', target: 'sim-node-02/DP-1', by: 'test', reason: 'test', created_at: new Date().toISOString(), expires_at: null });
    await site.hwm.rederive();
    await waitFor(async () => {
      const ev = await site.api('/events?node=sim-node-02&sources=spec', { as: site.admin });
      return ev.body.items.some((e: any) => e.message.includes(`spec ${gen + 1} failed`) && e.message.includes('outputs.DP-2'));
    }, 5000, 'failed ack event');
    expect(n.supervisor.spec!.generation).toBe(gen);
    const s = await site.api('/state', { as: site.admin });
    expect(s.body.nodes.find((x: any) => x.node === 'sim-node-02').spec).toMatchObject({ desired_generation: gen + 1, observed_generation: gen + 1 });
    n.platform.failApply.clear();
    await site.store.collection<any>('overrides').delete('oos-test');
    await site.hwm.rederive();
    await waitFor(() => n.supervisor.spec!.generation === gen + 2, 5000, 'recovered');
  });

  test('operations with a bad signature, another audience or a reused key are refused', async () => {
    const n = site.nodes.get('sim-node-01')!;
    const sent: any[] = [];
    const orig = n.supervisor.client.send.bind(n.supervisor.client);
    n.supervisor.client.send = (m) => (sent.push(m), orig(m));
    const base = { op_id: 'op-x.1', kind: 'reload_output' as const, audience: 'sim-node-01', targets: ['sim-node-01/DP-1'], params: {}, idempotency_key: 'k-' + crypto.randomUUID(), issued_at: '2026-01-01T00:00:00Z', deadline: '2099-01-01T00:00:00Z' };
    const forged = signDocument(generateKeys().privateKey, base);
    const other = signDocument(site.hwm.ctx.keys.privateKey, { ...base, op_id: 'op-x.2', audience: 'sim-node-02' });
    const late = signDocument(site.hwm.ctx.keys.privateKey, { ...base, op_id: 'op-x.3', idempotency_key: 'k-late', deadline: '2020-01-01T00:00:00Z' });
    const good = signDocument(site.hwm.ctx.keys.privateKey, { ...base, op_id: 'op-x.4' });
    for (const e of [forged, other, late, good, { ...good, op_id: 'op-x.5' }]) await (n.supervisor as any).onOperation(e);
    const updates = sent.filter((m) => m.type === 'op_update');
    expect(updates.map((u) => u.error?.code ?? 'ok')).toEqual(['signature', 'audience', 'deadline_exceeded', 'ok', 'signature']);
    n.supervisor.client.send = orig;
  });
});

describe('sessions', () => {
  test('a device must prove the enrolled key; a bridge cannot arrive through a bridge', async () => {
    const stranger = generateKeys();
    const ws = new WebSocket(`ws://127.0.0.1:${site.controller.port}/device`);
    const msgs: any[] = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      msgs.push(m);
      if (m.type === 'challenge') {
        // claims to be the bridge, with someone else's key
        ws.send(JSON.stringify({ type: 'hello', kind: 'bridge', id: 'sim-bridge', public_key: exportPublicPem(stranger.publicKey), boot_id: 'b', version: '0', schemas: [1], cached_generation: null }));
        ws.send(JSON.stringify({ type: 'auth', signature: signBytes(stranger.privateKey, authPayload('sim-bridge', m.nonce)) }));
      }
    };
    await waitFor(() => msgs.find((m) => m.type === 'reject'), 3000, 'reject');
    expect(msgs.find((m) => m.type === 'reject').reason).toBe('not enrolled');
    ws.close();
  });

  test('replaying another session’s signature fails (nonce binding)', async () => {
    const n = site.nodes.get('sim-node-01')!;
    const ws = new WebSocket(`ws://127.0.0.1:${site.controller.port}/device`);
    const msgs: any[] = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      msgs.push(m);
      if (m.type === 'challenge') {
        ws.send(JSON.stringify({ type: 'hello', kind: 'node', id: n.id, public_key: exportPublicPem(n.keys.publicKey), boot_id: 'b', version: '0', schemas: [1], cached_generation: null }));
        ws.send(JSON.stringify({ type: 'auth', signature: signBytes(n.keys.privateKey, authPayload(n.id, 'some-other-nonce')) }));
      }
    };
    await waitFor(() => msgs.find((m) => m.type === 'reject'), 3000, 'reject');
    expect(msgs.find((m) => m.type === 'reject').reason).toBe('bad signature');
    ws.close();
  });
});

describe('bridge alone', () => {
  test('with no controller, the bridge runs a due transition from its cached spec and switches panels on', async () => {
    const mdc = await driverSim.startMdcSimulator({ panels: [{ id: 1, power: 'off', input: 'HDMI1' }] });
    const controller = generateKeys();
    const keys = generateKeys();
    const stateDir = mkdtempSync(join(tmpdir(), 'ove-br-'));
    const at = new Date(Date.now() + 1500).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const spec = signDocument(controller.privateKey, {
      schema: 1, site: 's', bridge: 'b1', generation: 3, issued_at: '2026-12-17T00:00:00Z',
      nodes: [], holds: [], update_mirror: { images: [] }, secrets: {}, manual_change_grace: { r1: 'PT4H' },
      panels: [{ panel: 'p1', room: 'r1', protocol: 'mdc', host: '127.0.0.1', port: mdc.port, mdc_id: 1, secret_ref: null, desired: { power: 'schedule', input: 'DisplayPort 1' }, out_of_service: false }],
      schedule: { horizon_days: 14, transitions: [{ at: new Date(Date.now() - 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z'), room: 'r1', action: 'room_off', source: 'authored' }, { at, room: 'r1', action: 'room_on', source: 'authored' }] },
      sequences: [{ room: 'r1', nodes: [], panels: ['p1'], room_on: { wake_stagger_s: 0, wait_supervisors_s: 0, panel_stagger_s: 0, input: 'DisplayPort 1' }, room_off: { blank_first: false, panel_stagger_s: 0 } }]
    } satisfies Omit<BridgeSpec, 'signature'>);
    await Bun.write(join(stateDir, 'bridge-spec.json'), JSON.stringify(spec));
    const b = new Bridge({ id: 'b1', privateKey: keys.privateKey, controllerKey: controller.publicKey, controllerUrl: 'ws://127.0.0.1:1/device', listen: { hostname: '127.0.0.1', port: 0 }, stateDir, panelPollMs: 100, scheduleTickMs: 100, reportMs: 1000 });
    await b.start();
    await waitFor(() => mdc.panel(1).power === 'on' && mdc.panel(1).input === 'DisplayPort 1', 8000, 'panel on from the cached schedule');
    // nodes are refused while the controller is unreachable: they keep playing from their own cache
    expect((await fetch(`http://127.0.0.1:${b.nodePort}/node`)).status).toBe(503);
    await b.stop();
    await mdc.close();
  }, 15000);

  test('a bridge spec signed by another key is not loaded from cache', async () => {
    const keys = generateKeys();
    const stateDir = mkdtempSync(join(tmpdir(), 'ove-br-'));
    await Bun.write(join(stateDir, 'bridge-spec.json'), JSON.stringify(signDocument(generateKeys().privateKey, { schema: 1, site: 's', bridge: 'b1', generation: 1 })));
    const b = new Bridge({ id: 'b1', privateKey: keys.privateKey, controllerKey: generateKeys().publicKey, controllerUrl: 'ws://127.0.0.1:1/device', listen: { hostname: '127.0.0.1', port: 0 }, stateDir });
    await b.start();
    expect(b.spec).toBeNull();
    await b.stop();
  });
});

describe('ingest', () => {
  test('rejects unsigned and forged batches, and records a node may not file for another node', async () => {
    const n = site.nodes.get('sim-node-01')!;
    const rec = { time: '2026-12-17T10:00:00Z', source: 'console', level: 'error', message: 'x', node: 'sim-node-02', output: null, connector: null, panel: null, spec_generation: null, annotations: {}, boot_id: null, seq: 1, clock_offset_ms: 120 };
    const batch = { producer: n.id, producer_kind: 'node' as const, sent_at: '2026-12-17T10:00:00Z', dropped: 0, records: [rec, { ...rec, node: n.id, message: 'own record' }] };
    expect((await site.ingest.accept(batch)).status).toBe(401);
    expect((await site.ingest.accept(signDocument(generateKeys().privateKey, batch))).status).toBe(401);
    expect((await site.ingest.accept(signDocument(n.keys.privateKey, batch))).status).toBe(202);
    const ev = await site.api('/events?node=sim-node-01&text=own%20record&sources=console', { as: site.admin });
    expect(ev.body.items.length).toBe(1);
    expect(ev.body.items[0].clock_flagged).toBe(true);
    expect((await site.api('/events?node=sim-node-02&text=x&sources=console', { as: site.admin })).body.items.filter((e: any) => e.message === 'x').length).toBe(0);
  });
});

void canonicalJson;
void DeviceClient;
