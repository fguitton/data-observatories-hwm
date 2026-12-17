// In-process simulator of one legacy `ove-client` node (next-ove, branch `dev`).
// Shapes follow libs/ove-types/src/lib/hardware/service.ts and apps/ove-client/src/server/**:
// REST via trpc-to-openapi under /api/v1, raw JSON outputs, errors as `{ message, code }`.

export type SimBrowser = { browserId: number; displayId: number; url: string };

export type LegacyClientSimState = {
  up: boolean;
  browsers: SimBrowser[];
  /** `/info` responses keyed by `type` query value (`general` when absent). */
  info: Record<string, unknown>;
  rebooting: boolean;
  /** `env.BROWSERS.CONFIG` on the real client: URL per displayId (array index). */
  browserConfig: string[];
};

export type LegacyClientSim = {
  port: number;
  url: string;
  state: LegacyClientSimState;
  calls: { method: string; path: string; auth: string | null }[];
  forbidden: { method: string; path: string }[];
  close(): Promise<void>;
};

export type LegacyClientSimOptions = {
  key: string;
  /** ove-client display ids (0-based, as the real client numbers them). Default `[0]`. */
  displays?: number[];
  /** How long `POST /reboot` keeps the node down. Default 1000 ms. */
  reboot_ms?: number;
  /** How long a request is held without an answer while the node is down. Default 5000 ms. */
  hold_ms?: number;
  /** Initial browser config (URL per displayId); browsers are opened from it at start. Default `[]`. */
  browserConfig?: string[];
};

/** Routes the legacy adapter must never call (10-transition.md §3). Paths are relative to `/api/v1`. */
export const FORBIDDEN_ROUTES: { method: string; pattern: RegExp }[] = [
  { method: '*', pattern: /^\/execute\/?$/ },
  { method: '*', pattern: /^\/shutdown\/?$/ },
  { method: '*', pattern: /^\/start\/?$/ },
  { method: '*', pattern: /^\/volume\/?$/ },
  { method: '*', pattern: /^\/source\/?$/ },
  { method: '*', pattern: /^\/mute\/?$/ },
  { method: '*', pattern: /^\/unmute\/?$/ },
  { method: '*', pattern: /^\/audio(\/.*)?$/ },
  { method: '*', pattern: /^\/video(\/.*)?$/ },
  { method: '*', pattern: /^\/reconciliation\/state\/?$/ },
  { method: '*', pattern: /^\/live\/?$/ },
  { method: '*', pattern: /register|pair/i }
];

const PREFIX = '/api/v1';

// 1x1 PNG; the real client returns `thumbnail.toDataURL()` per screen.
export const SIM_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const trpcError = (status: number, code: string, message: string) => json({ message, code, issues: [] }, status);

const isForbidden = (method: string, path: string) =>
  FORBIDDEN_ROUTES.some((r) => (r.method === '*' || r.method === method) && r.pattern.test(path));

export function defaultInfo(displays: number[]): Record<string, unknown> {
  return {
    general: {
      version: '5.21.7',
      time: { current: 0, uptime: 0, timezone: 'GMT+0000', timezoneName: 'Coordinated Universal Time' },
      type: 'general'
    },
    cpu: {
      cpu: {
        manufacturer: 'Intel',
        brand: 'Core™ i7-9700',
        vendor: 'GenuineIntel',
        family: '6',
        model: '158',
        speed: 3,
        speedMin: 0.8,
        speedMax: 4.7,
        cores: 8,
        physicalCores: 8,
        processors: 1,
        socket: 'LGA1151',
        virtualization: true
      },
      flags: 'fpu vme de pse tsc msr pae mce cx8 apic sep mtrr sse sse2 avx avx2',
      cache: { l1d: 262144, l1i: 262144, l2: 2097152, l3: 12582912 },
      currentSpeed: { min: 3, max: 4.5, avg: 3.6, cores: [3.6, 3.6, 3.6, 3.6, 3.6, 3.6, 3.6, 3.6] },
      temperature: { main: 47, cores: [45, 46, 47, 47, 46, 45, 47, 48], max: 48, socket: [], chipset: null },
      type: 'cpu'
    },
    memory: {
      memory: {
        total: 34359738368,
        free: 21474836480,
        used: 12884901888,
        active: 8589934592,
        available: 25769803776,
        buffers: 268435456,
        cached: 4294967296,
        slab: 536870912,
        buffcache: 5100273664,
        swaptotal: 2147483648,
        swapused: 0,
        swapfree: 2147483648
      },
      layout: [{ size: 17179869184, bank: 'BANK 0', type: 'DDR4', clockSpeed: 2666 }, { size: 17179869184, bank: 'BANK 1', type: 'DDR4', clockSpeed: 2666 }],
      type: 'memory'
    },
    processes: {
      currentLoad: { avgLoad: 0.42, currentLoad: 18.5, currentLoadUser: 12.1, currentLoadSystem: 6.4, currentLoadIdle: 81.5, cpus: [] },
      fullLoad: 11.2,
      processes: { all: 312, running: 2, blocked: 0, sleeping: 310, unknown: 0, list: [] },
      services: [],
      processLoad: [],
      type: 'processes'
    },
    graphics: {
      graphics: {
        controllers: [{ vendor: 'NVIDIA', model: 'Quadro P4000', bus: 'PCI', vram: 8192, vramDynamic: false }],
        displays: displays.map((d, i) => ({
          vendor: 'Samsung',
          model: 'QM55C',
          deviceName: `DP-${i + 1}`,
          main: i === 0,
          builtin: false,
          connection: 'DisplayPort',
          resolutionX: 1920,
          resolutionY: 1080,
          currentResX: 1920,
          currentResY: 1080,
          currentRefreshRate: 60,
          positionX: i * 1920,
          positionY: 0,
          displayId: String(d)
        }))
      },
      type: 'graphics'
    },
    system: {
      system: { manufacturer: 'Dell Inc.', model: 'Precision 3630 Tower', version: '', serial: 'SIM0001', uuid: '00000000-0000-0000-0000-000000000001', sku: '0738', virtual: false },
      bios: { vendor: 'Dell Inc.', version: '2.20.0', releaseDate: '2023-03-01' },
      baseboard: { manufacturer: 'Dell Inc.', model: '0NNNCT', serial: 'SIM0001' },
      chassis: { manufacturer: 'Dell Inc.', type: 'Tower', serial: 'SIM0001' },
      type: 'system'
    },
    os: {
      os: { platform: 'linux', distro: 'Ubuntu', release: '22.04.4 LTS', kernel: '6.5.0-35-generic', arch: 'x64', hostname: 'ove-node-sim' },
      uuid: { os: 'sim', hardware: 'sim', macs: [] },
      versions: { node: '20.11.1' },
      shell: '/bin/bash',
      users: [],
      type: 'os'
    }
  };
}

export async function startLegacyClientSim(opts: LegacyClientSimOptions): Promise<LegacyClientSim> {
  const displays = opts.displays ?? [0];
  const rebootMs = opts.reboot_ms ?? 1000;
  const holdMs = opts.hold_ms ?? 5000;
  const state: LegacyClientSimState = {
    up: true,
    browsers: [],
    info: defaultInfo(displays),
    rebooting: false,
    browserConfig: opts.browserConfig ?? []
  };
  const calls: LegacyClientSim['calls'] = [];
  const forbidden: LegacyClientSim['forbidden'] = [];
  let nextBrowserId = 1;
  let bootedAt = Date.now();
  const held = new Set<() => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;

  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  };

  // A down host never answers; the request is held, then answered 503 only so the socket is not leaked.
  const hold = () =>
    new Promise<Response>((resolve) => {
      const done = () => {
        held.delete(done);
        clearTimeout(t);
        resolve(trpcError(503, 'SERVICE_UNAVAILABLE', 'node down'));
      };
      const t = setTimeout(done, holdMs);
      held.add(done);
    });

  // Real client: closeAll(), then one window per config entry (index = displayId).
  const openBrowsers = (): number[] => {
    state.browsers = [];
    const ids: number[] = [];
    state.browserConfig.forEach((url, displayId) => {
      if (!displays.includes(displayId)) return;
      const browserId = nextBrowserId++;
      state.browsers.push({ browserId, displayId, url });
      ids.push(browserId);
    });
    return ids;
  };

  openBrowsers();

  const readBody = async (req: Request): Promise<Record<string, unknown>> => {
    const text = await req.text();
    if (!text) return {};
    try {
      const v = JSON.parse(text);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  };

  const route = async (method: string, path: string, req: Request, query: URLSearchParams): Promise<Response> => {
    const key = `${method} ${path}`;
    switch (key) {
      case 'GET /status':
        return json('on');
      case 'GET /info': {
        const type = query.get('type') ?? 'general';
        const known = ['system', 'cpu', 'memory', 'battery', 'graphics', 'os', 'processes', 'fs', 'usb', 'printer', 'audio', 'network', 'wifi', 'bluetooth', 'docker', 'vbox'];
        const t = known.includes(type) ? type : 'general';
        const v = state.info[t] ?? { type: t };
        if (t === 'general' && v && typeof v === 'object' && 'time' in v) {
          const time = (v as { time: Record<string, unknown> }).time;
          return json({ ...v, time: { ...time, current: Date.now(), uptime: Math.floor((Date.now() - bootedAt) / 1000) } });
        }
        return json(v);
      }
      case 'GET /browsers':
        return json(Object.fromEntries(state.browsers.map((b) => [String(b.browserId), { displayId: b.displayId, url: b.url }])));
      case 'POST /browsers':
        return json(openBrowsers());
      case 'DELETE /browsers':
        state.browsers = [];
        return json(true);
      case 'POST /browsers/reload':
        return json(true);
      case 'GET /browsers/config':
        return json(state.browserConfig);
      case 'POST /browsers/config': {
        const body = await readBody(req);
        if (!Array.isArray(body.config) || !body.config.every((u) => typeof u === 'string')) {
          return trpcError(400, 'BAD_REQUEST', 'Input validation failed');
        }
        state.browserConfig = [...body.config];
        return json(true);
      }
      case 'POST /reboot':
        // Answer first, then go down, as `shutdown -r now` would.
        later(5, () => {
          state.up = false;
          state.rebooting = true;
          state.browsers = [];
          later(rebootMs, () => {
            state.up = true;
            state.rebooting = false;
            bootedAt = Date.now();
            openBrowsers();
          });
        });
        return json(true);
      case 'POST /screenshot': {
        const body = await readBody(req);
        const m = body.method;
        if (m !== 'upload' && m !== 'local' && m !== 'response') return trpcError(400, 'BAD_REQUEST', 'Input validation failed');
        const screens = body.screens === undefined ? [] : body.screens;
        if (!Array.isArray(screens) || !screens.every((s) => typeof s === 'number')) {
          return trpcError(400, 'BAD_REQUEST', 'Input validation failed');
        }
        if (screens.some((s) => s > displays.length - 1)) {
          return trpcError(500, 'INTERNAL_SERVER_ERROR', `Invalid screen ID: ${screens.join(',')}`);
        }
        if (m === 'upload') return trpcError(500, 'INTERNAL_SERVER_ERROR', 'Not Implemented');
        if (m === 'local') return json(screens.map((s) => `${s}-${new Date().toISOString()}.png`));
        return json(screens.map(() => `data:image/png;base64,${SIM_PNG_BASE64}`));
      }
    }
    const reload = /^\/browsers\/(\d+)\/reload$/.exec(path);
    if (method === 'POST' && reload) {
      const id = Number(reload[1]);
      if (!state.browsers.some((b) => b.browserId === id)) {
        return trpcError(500, 'INTERNAL_SERVER_ERROR', `No browser with ID: ${id}`);
      }
      return json(true);
    }
    return trpcError(404, 'NOT_FOUND', 'Not found');
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: Math.max(10, Math.ceil(holdMs / 1000) + 5),
    fetch: async (req) => {
      const u = new URL(req.url);
      const auth = req.headers.get('authorization');
      if (!u.pathname.startsWith(PREFIX)) {
        calls.push({ method: req.method, path: u.pathname, auth });
        return trpcError(404, 'NOT_FOUND', 'Not found');
      }
      const path = u.pathname.slice(PREFIX.length) || '/';
      calls.push({ method: req.method, path, auth });
      // Recorded regardless of auth or up state: any attempt fails the contract.
      if (isForbidden(req.method, path)) {
        forbidden.push({ method: req.method, path });
        return trpcError(410, 'GONE', 'route is on the never-called list (10-transition.md §3)');
      }
      if (!state.up) return hold();
      // Real client: decodeURIComponent(header).split(' ').slice(1).join(' ') === stored key.
      let user: string | null = null;
      if (auth) {
        const [scheme, ...rest] = decodeURIComponent(auth).split(' ');
        if (scheme === 'Bearer') user = rest.join(' ');
      }
      if (user !== opts.key) return trpcError(401, 'UNAUTHORIZED', 'UNAUTHORIZED');
      return route(req.method, path, req, u.searchParams);
    }
  });

  const port = server.port as number;
  return {
    port,
    url: `http://127.0.0.1:${port}${PREFIX}`,
    state,
    calls,
    forbidden,
    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const done of held) done();
      await server.stop(true);
    }
  };
}
