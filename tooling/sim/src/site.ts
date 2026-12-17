// A simulated site: its configuration in the store, real keys, and every component running in one process.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KeyObject } from 'node:crypto';
import { Bridge } from '@ove/bridge';
import { bootstrapAdmin, createController, OutboxMailer, serve, SmtpMailer, type Config, type Hwm } from '@ove/controller';
import { sim as driverSim } from '@ove/drivers';
import { createIngest } from '@ove/ingest';
import { startLegacyClientSim, type LegacyClientSim } from '@ove/legacy-client-sim';
import { fingerprint, generateKeys, type KeyPair } from '@ove/spec-schema';
import { MemoryStore, MongoStore, type Store } from '@ove/store';
import { DesktopPlatform, SimPlatform, Supervisor } from '@ove/supervisor';
import { startContentServer } from './content';

export type SiteOptions = {
  nodes?: number;
  outputsPerNode?: number;
  legacyNodes?: number;
  grace?: string;
  weekly?: { days: string[]; on: string; off: string }[];
  config?: Partial<Config>;
  fast?: boolean;
  dir?: string;
  /** Controller port; 0 picks a free one. */
  port?: number;
  /** `mongodb://…` to use MongoDB instead of memory. The database is emptied at start. */
  storeUrl?: string;
  /** `smtp://…` to deliver mail (Mailpit in compose.yaml) as well as keeping it in the outbox. */
  smtpUrl?: string;
  /**
   * Run the nodes on real Chrome windows (DesktopPlatform) showing a local stand-in wall page, instead of the
   * virtual platform. The wall is laid out one row per node.
   */
  /**
   * Real Chrome windows. Each machine's windows sit in a fixed column of the screen, its outputs stacked: where its
   * panels "hang". With `shuffle`, machines hang in a different order from the one the configuration lists them in,
   * as if the cabling were unknown, so the wall starts scrambled and wall setup has something to solve.
   */
  chrome?: { path: string; scale?: number; contentPort?: number; shuffle?: boolean };
  /**
   * The last this many nodes are not in the configuration: they start with a key nobody enrolled, show their
   * enrolment code and wait for an administrator to approve them in the console. The wall keeps room for them.
   */
  unenrolled?: number;
};

/** `platform` is the virtual platform; in Chrome mode `desktop` drives real windows and the supervisor uses it. */
export type SimNode = { id: string; keys: KeyPair; platform: SimPlatform; desktop: DesktopPlatform | null; supervisor: Supervisor; stateDir: string; up: boolean };

/** The sim's configuration: one site, room and wall, its nodes and panels. Seeded into MongoDB at start. */
export function simConfiguration(o: { nodes: { id: string; fingerprint: string; connectors: string[] }[]; legacy: { id: string; port: number; displays: number }[]; bridgeFp: string; mdcPort: number; pjPort: number; grace: string; weekly: SiteOptions['weekly']; contentOrigin?: string; wallCols?: number; stacked?: boolean; spareCols?: number }) {
  const config = { sites: [] as unknown[], rooms: [] as unknown[], walls: [] as unknown[], nodes: [] as unknown[], policies: [] as unknown[], images: {} as unknown, models: {} as unknown };
  const w = (p: string, v: unknown) => {
    const [list] = p.split('/') as [keyof typeof config];
    if (list === 'images' || list === 'models') config[list] = v;
    else (config[list] as unknown[]).push(v);
  };
  const outputs = [...o.nodes.flatMap((n) => n.connectors.map((c) => `${n.id}/${c}`)), ...o.legacy.flatMap((l) => Array.from({ length: l.displays }, (_, i) => `${l.id}/DP-${i + 1}`))];
  // stacked: one column per machine with its screens one above the other, as in the observatory
  const rowsStacked = Math.max(1, ...o.nodes.map((n) => n.connectors.length));
  const stackedPositions: Record<string, string> = {};
  o.nodes.forEach((n, i) => n.connectors.forEach((c, j) => (stackedPositions[`${i + 1}:${j + 1}`] = `${n.id}/${c}`)));
  o.legacy.forEach((l, k) => (stackedPositions[`${o.nodes.length + k + 1}:1`] = `${l.id}/DP-1`));
  const cols = outputs.length;
  w('sites', { id: 'sim-site', name: 'Simulated site', bridges: [{ id: 'sim-bridge', fingerprint: o.bridgeFp, segments: ['sim-lan'] }], stale_after_s: 60 });
  w('rooms', {
    id: 'sim-room',
    site: 'sim-site',
    name: 'Simulated room',
    walls: ['sim-wall'],
    manual_change_grace: o.grace,
    schedule: { timezone: 'Europe/London', weekly: o.weekly ?? [] },
    sequences: { room_on: { wake_stagger_s: 0, wait_supervisors_s: 20, panel_stagger_s: 0, input: 'DisplayPort 1' }, room_off: { blank_first: true, panel_stagger_s: 0 } },
    panels: [
      { id: 'panel-1', model: 'samsung-qm55c', protocol: 'mdc', host: '127.0.0.1', port: o.mdcPort, mdc_id: 1, position: { wall: 'sim-wall', c: 1, r: 1 } },
      { id: 'panel-2', model: 'samsung-qm55c', protocol: 'mdc', host: '127.0.0.1', port: o.mdcPort, mdc_id: 2, position: { wall: 'sim-wall', c: 2, r: 1 } },
      { id: 'projector-1', model: 'generic-pjlink', protocol: 'pjlink', host: '127.0.0.1', port: o.pjPort, secret_ref: 'pjlink/projector-1' }
    ]
  });
  w('walls', {
    id: 'sim-wall',
    room: 'sim-room',
    name: 'Simulated wall',
    grid: o.stacked ? { cols: Math.max(2, o.nodes.length + o.legacy.length + (o.spareCols ?? 0)), rows: rowsStacked } : { cols: o.wallCols ?? cols, rows: o.wallCols ? Math.ceil(outputs.length / o.wallCols) : 1 },
    screen_px: { w: 1920, h: 1080 },
    url_template: `${o.contentOrigin ?? 'https://vizzy.example'}/wall/?w={wall}&c={c}&r={r}`,
    policy: 'wall-default',
    positions: o.stacked ? stackedPositions : Object.fromEntries(outputs.map((out, i) => (o.wallCols ? [`${(i % o.wallCols) + 1}:${Math.floor(i / o.wallCols) + 1}`, out] : [`${i + 1}:1`, out])))
  });
  for (const n of o.nodes) w('nodes', { id: n.id, site: 'sim-site', serial: `SN-${n.id}`, mac: macFor(n.id), segment: 'sim-lan', fingerprint: n.fingerprint, model: 'render-node-2024', outputs: n.connectors.map((c) => ({ connector: c, mode: '1920x1080@60' })), image_ring: 'ring-2' });
  for (const l of o.legacy)
    w('nodes', { id: l.id, site: 'sim-site', management: 'legacy', serial: `SN-${l.id}`, mac: macFor(l.id), ip: '127.0.0.1', segment: 'sim-lan', model: 'render-node-2024', outputs: Array.from({ length: l.displays }, (_, i) => ({ connector: `DP-${i + 1}`, mode: '1920x1080@60' })), image_ring: 'ring-2', legacy: { port: l.port, secret_ref: `legacy/${l.id}`, displays: Object.fromEntries(Array.from({ length: l.displays }, (_, i) => [String(i), `DP-${i + 1}`])) } });
  w('policies', { id: 'wall-default', url_allowlist: [o.contentOrigin ?? 'https://vizzy.example'] });
  w('images', { rings: { 'ring-2': { version: '2026.12.1' } }, rollback_after_s: 600 });
  w('models', {
    panels: { 'samsung-qm55c': { protocol: 'mdc', inputs: ['DisplayPort 1', 'HDMI1', 'HDMI2'], temp_warn_c: 60, temp_max_c: 70 }, 'generic-pjlink': { protocol: 'pjlink', inputs: ['HDMI1', 'HDMI2'] } },
    nodes: { 'render-node-2024': { outputs: 4, temp_warn_c: 80 } }
  });
  return config;
}

export function macFor(id: string) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return ['02', '00', ...[24, 16, 8, 0].map((s) => ((h >>> s) & 0xff).toString(16).padStart(2, '0'))].join(':');
}

export async function startSite(opts: SiteOptions = {}) {
  const fast = opts.fast ?? true;
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'ove-sim-'));
  const store: Store = opts.storeUrl ? await MongoStore.connect(opts.storeUrl) : new MemoryStore();
  if (store instanceof MongoStore) await store.dropDatabase();
  const mailer = opts.smtpUrl ? new SmtpMailer(store, opts.smtpUrl, 'OVE-HWM sim <hwm@sim.example>') : new OutboxMailer(store, false);
  const controllerKeys = generateKeys();
  const bridgeKeys = generateKeys();
  const nodeCount = opts.nodes ?? 2;
  const per = opts.outputsPerNode ?? 2;
  const connectors = Array.from({ length: per }, (_, i) => `DP-${i + 1}`);
  const unenrolled = Math.min(opts.unenrolled ?? 0, nodeCount);
  const nodeKeys = Array.from({ length: nodeCount }, (_, i) => ({ id: `sim-node-${String(i + 1).padStart(2, '0')}`, keys: generateKeys() }));

  // simulators on the "hardware network"
  const mdc = await driverSim.startMdcSimulator({ panels: [{ id: 1, power: 'off', input: 'DisplayPort 1', temp_c: 41 }, { id: 2, power: 'off', input: 'DisplayPort 1', temp_c: 43 }] });
  const pj = await driverSim.startPjlinkSimulator({ password: 'projector-secret', power: 'off' });
  const legacyKey = 'legacy-only-key-' + crypto.randomUUID();
  const legacySims: { id: string; sim: LegacyClientSim }[] = [];
  for (let i = 0; i < (opts.legacyNodes ?? 1); i++) legacySims.push({ id: `sim-legacy-${String(i + 1).padStart(2, '0')}`, sim: await startLegacyClientSim({ key: legacyKey, displays: [0], reboot_ms: 300, hold_ms: 3500 }) });

  const content = opts.chrome ? startContentServer(opts.chrome.contentPort ?? 0) : null;
  const configuration = simConfiguration({
    contentOrigin: content ? `http://127.0.0.1:${content.port}` : undefined,
    stacked: !!opts.chrome || !!opts.unenrolled,
    spareCols: unenrolled,
    nodes: nodeKeys.slice(0, nodeCount - unenrolled).map((n) => ({ id: n.id, fingerprint: fingerprint(n.keys.publicKey), connectors })),
    legacy: legacySims.map((l) => ({ id: l.id, port: l.sim.port, displays: 1 })),
    bridgeFp: fingerprint(bridgeKeys.publicKey),
    mdcPort: mdc.port,
    pjPort: pj.port,
    grace: opts.grace ?? 'PT4H',
    weekly: opts.weekly
  });

  const secrets: Record<string, string> = { 'pjlink/projector-1': 'projector-secret' };
  for (const l of legacySims) secrets[`legacy/${l.id}`] = legacyKey;
  const hwm: Hwm = createController({ store, mailer, privateKey: controllerKeys.privateKey, secrets, config: { dev: true, clientCertHeader: 'x-client-cert-subject', alertIntervalMs: 3600000, rateLimitPerSecond: 1000, ...opts.config } });
  await hwm.config.seed(configuration, 'sim');
  await hwm.config.load();
  const adminId = (await bootstrapAdmin(hwm, 'admin@sim.example', 'Sim Admin'))!;
  const controller = serve(hwm, opts.port ?? 0, '127.0.0.1');
  const ingest = createIngest(store);
  const ingestServer = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: ingest.fetch });
  const base = `http://127.0.0.1:${controller.port}`;

  const nodes = new Map<string, SimNode>();
  const macToNode = new Map<string, string>();
  const bridge = new Bridge({
    id: 'sim-bridge',
    privateKey: bridgeKeys.privateKey,
    controllerKey: controllerKeys.publicKey,
    controllerUrl: `ws://127.0.0.1:${controller.port}/device`,
    listen: { hostname: '127.0.0.1', port: 0 },
    stateDir: join(dir, 'bridge'),
    panelPollMs: fast ? 150 : 10000,
    scheduleTickMs: fast ? 200 : 5000,
    reportMs: fast ? 150 : 10000,
    legacy: { statusEveryMs: fast ? 250 : 15000, reconcileEveryMs: fast ? 250 : 60000 },
    // Wake-on-LAN powers a simulated node back on
    wake: async (mac) => {
      const id = macToNode.get(mac);
      const n = id ? nodes.get(id) : undefined;
      if (n && !n.up) {
        n.up = true;
        setTimeout(() => void n.supervisor.coldBoot(), 100);
      }
    },
    reachable: async (n) => (n.management === 'legacy' ? true : (nodes.get(n.node)?.up ?? false))
  });
  await bridge.start();

  for (const [index, { id, keys }] of nodeKeys.entries()) {
    macToNode.set(macFor(id), id);
    // where this machine's panels physically hang: its own column, or the next one round when shuffled
    const column = opts.chrome?.shuffle && nodeKeys.length > 1 ? ((index + 1) % nodeKeys.length) + 1 : index + 1;
    const stateDir = join(dir, 'nodes', id);
    const entry = { id, keys, stateDir, up: true, desktop: null } as SimNode;
    entry.platform = new SimPlatform({
      serial: `SN-${id}`,
      mac: macFor(id),
      hostname: id,
      connectors,
      loadDelayMs: 20,
      onReboot: () => setTimeout(() => void entry.supervisor.coldBoot(), 150),
      onPowerOff: () => {
        entry.up = false;
        entry.supervisor.client.stop();
      }
    });
    if (opts.chrome)
      entry.desktop = new DesktopPlatform({
        chrome: opts.chrome.path,
        profilesDir: join(stateDir, 'profiles'),
        serial: `SN-${id}`,
        mac: macFor(id),
        hostname: id,
        connectors,
        scale: opts.chrome.scale ?? 0.25,
        place: (connector) => ({ c: column, r: connectors.indexOf(connector) + 1 }),
        imageVersion: '2026.12.1', // the ring's version, as the virtual platform reports
        onReboot: () => setTimeout(() => void entry.supervisor.coldBoot(), 1000),
        onPowerOff: () => {
          entry.up = false;
          entry.supervisor.client.stop();
        }
      });
    entry.supervisor = makeSupervisor(entry, `ws://127.0.0.1:${bridge.nodePort}/node`, controllerKeys.publicKey, `http://127.0.0.1:${ingestServer.port}/ingest/v1/batch`, fast);
    nodes.set(id, entry);
    await entry.supervisor.start();
  }

  // ── helpers for tests and demos ──
  const cookies = new Map<string, string>();
  async function signIn(email: string) {
    const start = await fetch(`${base}/auth/email/start`, { method: 'POST', body: JSON.stringify({ email }), headers: { 'content-type': 'application/json' } });
    const { dev_code } = (await start.json()) as { dev_code: string };
    const res = await fetch(`${base}/auth/email/verify`, { method: 'POST', body: JSON.stringify({ email, code: dev_code }), headers: { 'content-type': 'application/json' } });
    if (!res.ok) throw new Error(`sign-in failed for ${email}: ${res.status}`);
    const c = res.headers.get('set-cookie')!.split(';')[0]!;
    cookies.set(email, c);
    return c;
  }
  async function api<T = any>(path: string, init: { method?: string; body?: unknown; as?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: T; headers: Headers }> {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    if (init.as) headers.cookie = cookies.get(init.as) ?? (await signIn(init.as));
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}/api/v1${path}`, { method: init.method ?? 'GET', headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined, redirect: 'manual' });
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body, headers: res.headers };
  }
  async function stop() {
    for (const n of nodes.values()) n.supervisor.stop();
    await bridge.stop();
    hwm.stopBackground();
    controller.stop(true);
    ingestServer.stop(true);
    await mdc.close();
    await pj.close();
    for (const l of legacySims) await l.sim.close();
    for (const n of nodes.values()) n.desktop?.shutdown();
    content?.stop(true);
    if (mailer instanceof SmtpMailer) mailer.close();
    // let writes already in flight (reports, events) finish before the connection goes
    if (store instanceof MongoStore) await new Promise((r) => setTimeout(r, 500));
    await store.close();
  }
  return { dir, content, store, hwm, controller, base, ingest, bridge, nodes, mdc, pj, legacySims, controllerKeys, adminId, admin: 'admin@sim.example', signIn, api, stop };
}

export function makeSupervisor(n: { id: string; keys: KeyPair; platform: SimPlatform; desktop?: DesktopPlatform | null; stateDir: string }, url: string, controllerKey: KeyObject, ingestUrl: string | null, fast = true) {
  return new Supervisor({ id: n.id, privateKey: n.keys.privateKey, controllerKey, url, ingestUrl, platform: n.desktop ?? n.platform, stateDir: n.stateDir, observeIntervalMs: fast ? 150 : 10000, shipIntervalMs: fast ? 150 : 5000, frames: { intervalMs: fast ? 150 : 2000, confirmEveryMs: fast ? 1000 : 30000 } });
}

export type Site = Awaited<ReturnType<typeof startSite>>;

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 10000, what = 'condition'): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${(last as Error).message}` : ''}`);
}
