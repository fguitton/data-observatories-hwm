import { describe, expect, test } from 'bun:test';
import { MachineFacts } from '@ove/facility-api';
import type { NodeSpec, NodeSpecOutput } from '@ove/spec-schema';
import type { z } from 'zod';
import { thumbOf } from '../src/frames';
import { bgrToRaster, type ScreenGrab, type WindowsHost } from '../src/platform/windows-host';
import { identifyMonitors, pnpKey, resolveConnector, type WmiMonitor, type RawMonitor } from '../src/platform/windows-monitors';
import { parsePhaseOffset, policyRegCommands, WindowsPlatform } from '../src/platform/windows';

const GUID = '{e6f07b5f-ee97-4a90-b076-33f57bf4eaa7}';
const path = (pnp: string, uid: number) => `\\\\?\\DISPLAY#${pnp}#5&1a2b3c&0&UID${uid}#${GUID}`;
const edid = (pnp: string, uid: number, serial: string): WmiMonitor => ({ instance: `DISPLAY\\${pnp}\\5&1a2b3c&0&UID${uid}_0`, manufacturer: pnp.slice(0, 3), product: pnp.slice(3), serial, name: 'TEST PANEL' });

// Two 1920×1080 panels stacked; the primary is the bottom one, so the top one sits at negative y.
const top = (device: string): RawMonitor => ({ device, x: 0, y: -1080, width: 1920, height: 1080, primary: false, path: path('SAM7101', 4352) });
const bottom = (device: string): RawMonitor => ({ device, x: 0, y: 0, width: 1920, height: 1080, primary: true, path: path('SAM7101', 4353) });
const EDIDS = [edid('SAM7101', 4352, 'H4ZR100001'), edid('SAM7101', 4353, 'H4ZR100002')];

describe('monitor identity', () => {
  test('stacked monitors keep their names when Windows swaps their numbers between boots', () => {
    const boot1 = identifyMonitors([top('\\\\.\\DISPLAY1'), bottom('\\\\.\\DISPLAY2')], EDIDS);
    const boot2 = identifyMonitors([bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')], EDIDS);
    for (const boot of [boot1, boot2]) {
      expect(resolveConnector(boot, 'TOP')).toMatchObject({ y: -1080, row: 1, col: 1 });
      expect(resolveConnector(boot, 'BOTTOM')).toMatchObject({ y: 0, row: 2, col: 1 });
    }
    expect(resolveConnector(boot1, 'TOP')!.device).toBe('\\\\.\\DISPLAY1');
    expect(resolveConnector(boot2, 'TOP')!.device).toBe('\\\\.\\DISPLAY2');
    // same names in the same order, whatever the enumeration order
    expect(boot1.map((m) => m.names)).toEqual(boot2.map((m) => m.names));
    expect(boot1.map((m) => m.names)).toEqual([
      ['TOP', 'R1C1', 'EDID-SAM7101-H4ZR100001'],
      ['BOTTOM', 'R2C1', 'EDID-SAM7101-H4ZR100002']
    ]);
  });

  test('also when the enumeration order and the primary both change', () => {
    const a = identifyMonitors([{ ...top('\\\\.\\DISPLAY2'), y: 0, primary: true }, { ...bottom('\\\\.\\DISPLAY1'), y: 1080, primary: false }]);
    expect(resolveConnector(a, 'TOP')!.device).toBe('\\\\.\\DISPLAY2');
    expect(resolveConnector(a, 'bottom')!.device).toBe('\\\\.\\DISPLAY1');
  });

  test('an EDID name follows its panel, even if the arrangement is swapped', () => {
    const swapped = identifyMonitors([{ ...top('\\\\.\\DISPLAY1'), y: 0 }, { ...bottom('\\\\.\\DISPLAY2'), y: -1080 }], EDIDS);
    expect(resolveConnector(swapped, 'EDID-SAM7101-H4ZR100001')!.y).toBe(0);
    expect(resolveConnector(swapped, 'TOP')!.names).toContain('EDID-SAM7101-H4ZR100002');
  });

  test('device paths and WMI instance names give the same key', () => {
    expect(pnpKey(path('DEL41B8', 4352))).toBe('DISPLAY\\DEL41B8\\5&1A2B3C&0&UID4352');
    expect(pnpKey('DISPLAY\\DEL41B8\\5&1a2b3c&0&UID4352_0')).toBe('DISPLAY\\DEL41B8\\5&1A2B3C&0&UID4352');
  });

  test('no EDID name when serials are missing, zero or shared', () => {
    const ms = identifyMonitors([top('a'), bottom('b')], [edid('SAM7101', 4352, '0'), edid('SAM7101', 4353, '')]);
    expect(ms.flatMap((m) => m.names).some((n) => n.startsWith('EDID-'))).toBe(false);
    const same = identifyMonitors([top('a'), bottom('b')], [edid('SAM7101', 4352, 'X1'), edid('SAM7101', 4353, 'X1')]);
    expect(same.flatMap((m) => m.names).some((n) => n.startsWith('EDID-'))).toBe(false);
  });

  test('a lone monitor is MAIN, so a missing panel never takes the other one\'s content', () => {
    const ms = identifyMonitors([bottom('\\\\.\\DISPLAY1')]);
    expect(ms[0]!.names).toEqual(['MAIN', 'R1C1']);
    expect(resolveConnector(ms, 'TOP')).toBeNull();
    expect(resolveConnector(ms, 'BOTTOM')).toBeNull();
  });

  test('side by side is LEFT and RIGHT; a grid is R<r>C<c>; offsets and unequal sizes still band', () => {
    const lr = identifyMonitors([
      { device: 'b', x: 1920, y: 30, width: 1920, height: 1080, primary: false, path: null },
      { device: 'a', x: 0, y: 0, width: 2560, height: 1440, primary: true, path: null }
    ]);
    expect(lr.map((m) => [m.device, m.names[0]])).toEqual([
      ['a', 'LEFT'],
      ['b', 'RIGHT']
    ]);
    const grid = identifyMonitors([0, 1, 2, 3].map((i) => ({ device: `d${3 - i}`, x: (i % 2) * 1920, y: Math.floor(i / 2) * 1080, width: 1920, height: 1080, primary: i === 0, path: null })));
    expect(grid.map((m) => m.names)).toEqual([['R1C1'], ['R1C2'], ['R2C1'], ['R2C2']]);
  });

  test('mirrored monitors (same bounds) get no position name', () => {
    const ms = identifyMonitors([bottom('a'), bottom('b')]);
    expect(ms.every((m) => m.names.length === 0)).toBe(true);
    expect(resolveConnector(ms, 'R1C1')).toBeNull();
  });
});

class FakeHost implements WindowsHost {
  grabs: { x: number; y: number; width: number; height: number }[] = [];
  constructor(public monitorsNow: RawMonitor[], public edids: WmiMonitor[] = []) {}
  async monitors() {
    return { monitors: this.monitorsNow, edids: this.edids };
  }
  /** A white left half and a black right half, in GDI's padded BGR rows. */
  async grab(rect: { x: number; y: number; width: number; height: number }): Promise<ScreenGrab> {
    this.grabs.push(rect);
    const stride = Math.ceil((rect.width * 3) / 4) * 4;
    const bgr = new Uint8Array(stride * rect.height);
    for (let y = 0; y < rect.height; y++) for (let x = 0; x < rect.width / 2; x++) bgr.fill(255, y * stride + x * 3, y * stride + x * 3 + 3);
    return { width: rect.width, height: rect.height, stride, bgr };
  }
  async machine() {
    return { serial: 'SERIAL', maker: 'Dell Inc.', model: 'Precision 3660' };
  }
  close() {}
}

class TestPlatform extends WindowsPlatform {
  started: NodeSpecOutput[] = [];
  args(o: NodeSpecOutput) {
    return this.browserArgs(o, 'C:\\p');
  }
  /** Records the browsers it would start instead of starting them. */
  protected override async restart(o: NodeSpecOutput) {
    this.started.push(o);
  }
}

/** A 128-byte EDID block with a maker, a monitor name (0xFC) and a serial (0xFF) descriptor. */
function edidBytes(make: string, name: string, serial: string): Uint8Array {
  const b = new Uint8Array(128);
  b.set([0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0]);
  const id = ((make.charCodeAt(0) - 64) << 10) | ((make.charCodeAt(1) - 64) << 5) | (make.charCodeAt(2) - 64);
  b[8] = id >> 8;
  b[9] = id & 0xff;
  const text = (off: number, tag: number, s: string) => {
    b[off + 3] = tag;
    b.set([...(s + '\n').padEnd(13, ' ')].slice(0, 13).map((c) => c.charCodeAt(0)), off + 5);
  };
  b.fill(1, 54, 72); // descriptor 1: a timing
  text(72, 0xff, serial);
  text(90, 0xfc, name);
  return b;
}

const output = (connector: string): NodeSpecOutput => ({ output: `node/${connector}`, connector, mode: '1920x1080@60', rotation: 0, wall: 'w', c: 1, r: connector === 'TOP' ? 1 : 2, url: 'https://wall.example/', profile: connector.toLowerCase(), policy: null, enabled: true });
const spec = { outputs: [output('TOP'), output('BOTTOM'), output('DP-1')] } as unknown as z.infer<typeof NodeSpec>;
const make = (host: FakeHost, runs: string[][] = []) => new TestPlatform({ browser: 'C:\\chrome.exe', profilesDir: '/nonexistent/profiles', dataDir: '/nonexistent', serial: 's', mac: 'm', host, run: (cmd) => (runs.push(cmd), { exitCode: 0, stdout: '', stderr: '' }) });

describe('Windows platform', () => {
  test('each browser opens on its own monitor across a reboot that swaps the display numbers', async () => {
    const host = new FakeHost([top('\\\\.\\DISPLAY1'), bottom('\\\\.\\DISPLAY2')]);
    const p = make(host);
    await p.refresh();
    expect(p.args(output('TOP'))).toEqual(expect.arrayContaining(['--kiosk', '--window-position=0,-1080', '--window-size=1920,1080', '--remote-debugging-pipe', '--user-data-dir=C:\\p']));
    expect(p.args(output('BOTTOM'))).toContain('--window-position=0,0');
    host.monitorsNow = [bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')];
    const after = make(host);
    await after.refresh();
    expect(after.args(output('TOP'))).toContain('--window-position=0,-1080');
    expect(after.args(output('BOTTOM'))).toContain('--window-position=0,0');
    expect(() => after.args(output('DP-1'))).toThrow(/DP-1 not connected.*TOP/);
  });

  test('observed outputs report presence by name, and the Windows device in annotations', async () => {
    const p = make(new FakeHost([top('\\\\.\\DISPLAY2'), { ...bottom('\\\\.\\DISPLAY1'), width: 1280, height: 720 }], EDIDS));
    const out = await p.outputs(spec);
    expect(out.map((o) => [o.connector, o.present, o.running])).toEqual([
      ['TOP', true, false],
      ['BOTTOM', true, false],
      ['DP-1', false, false]
    ]);
    expect(out[0]!.mode).toBe('1920x1080@60');
    expect(out[1]!.mode).toBe('1280x720'); // differs from the spec: reported, so drift shows
    expect(out[0]!.annotations.windows).toMatchObject({ device: '\\\\.\\DISPLAY2', bounds: '0,-1080 1920x1080', names: 'TOP R1C1 EDID-SAM7101-H4ZR100001' });
  });

  test('a monitor change is reported as a display record', async () => {
    const host = new FakeHost([top('a'), bottom('b')]);
    const p = make(host);
    const records: string[] = [];
    p.onRecord((r) => records.push(`${r.source}:${r.message}`));
    await p.refresh();
    host.monitorsNow = [bottom('b')];
    await p.refresh();
    expect(records).toEqual(['display:monitors changed: MAIN=b@0,0 1920x1080']);
  });

  test('screen() grabs the monitor\'s own rectangle once, at its own pixels', async () => {
    const host = new FakeHost([bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')]);
    const p = make(host);
    await p.refresh();
    const r = await p.screen(output('TOP'));
    expect(host.grabs).toEqual([{ x: 0, y: -1080, width: 1920, height: 1080 }]);
    expect([r.width, r.height, r.rgb.length]).toEqual([1920, 1080, 1920 * 1080 * 3]);
    expect([...r.rgb.subarray(0, 3)]).toEqual([255, 255, 255]);
    expect([...r.rgb.subarray(1919 * 3, 1920 * 3)]).toEqual([0, 0, 0]);
  });

  test('capture() is one grab, shrunk to fit and encoded as JPEG', async () => {
    const host = new FakeHost([bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')]);
    const p = make(host);
    await p.refresh();
    const c = await p.capture(output('BOTTOM'), 480, 270);
    expect(host.grabs).toEqual([{ x: 0, y: 0, width: 1920, height: 1080 }]);
    expect(c).toMatchObject({ mime: 'image/jpeg', width: 480, height: 270 });
    expect([...Buffer.from(c.data, 'base64').subarray(0, 2)]).toEqual([0xff, 0xd8]);
  });

  test('the grab makes a thumbnail with the light half on the left', async () => {
    const p = make(new FakeHost([top('a'), bottom('b')]));
    await p.refresh();
    const t = thumbOf(await p.screen(output('TOP')));
    expect([t[0], t[31]]).toEqual([255, 0]);
  });

  test('browser policy goes to the user policy key, lists as numbered subkeys', () => {
    expect(policyRegCommands('HKCU\\Software\\Policies\\Google\\Chrome', { URLAllowlist: ['a.example', 'b.example'], SyncDisabled: true, DeveloperToolsAvailability: 2 })).toEqual([
      ['reg', 'delete', 'HKCU\\Software\\Policies\\Google\\Chrome\\URLAllowlist', '/f'],
      ['reg', 'add', 'HKCU\\Software\\Policies\\Google\\Chrome\\URLAllowlist', '/v', '1', '/t', 'REG_SZ', '/d', 'a.example', '/f'],
      ['reg', 'add', 'HKCU\\Software\\Policies\\Google\\Chrome\\URLAllowlist', '/v', '2', '/t', 'REG_SZ', '/d', 'b.example', '/f'],
      ['reg', 'add', 'HKCU\\Software\\Policies\\Google\\Chrome', '/v', 'SyncDisabled', '/t', 'REG_DWORD', '/d', '1', '/f'],
      ['reg', 'add', 'HKCU\\Software\\Policies\\Google\\Chrome', '/v', 'DeveloperToolsAvailability', '/t', 'REG_DWORD', '/d', '2', '/f']
    ]);
  });

  test('Edge gets the Edge policy key; a refused write fails the policies field', async () => {
    const runs: string[][] = [];
    const p = new WindowsPlatform({ browser: 'C:\\x\\msedge.exe', profilesDir: '/nonexistent', dataDir: '/nonexistent', serial: 's', mac: 'm', host: new FakeHost([]), run: (cmd) => (runs.push(cmd), cmd[1] === 'add' ? { exitCode: 1, stdout: '', stderr: 'ERROR: Access is denied.' } : { exitCode: 0, stdout: '', stderr: '' }) });
    const acks = await p.apply({ outputs: [], policies: { p: { url_allowlist: ['https://wall.example/'], devtools: false, downloads: false, extensions: false, password_manager: false, first_run_prompts: false } } } as unknown as z.infer<typeof NodeSpec>, null);
    expect(runs[0]![2]).toStartWith('HKCU\\Software\\Policies\\Microsoft\\Edge\\');
    expect(acks.find((a) => a.field === 'policies')).toMatchObject({ status: 'failed', reason: expect.stringContaining('Access is denied') });
  });

  test('clock offset from w32tm', () => {
    expect(parsePhaseOffset('Leap Indicator: 0(no warning)\r\nPhase Offset: -0.0012346s\r\nClockRate: 0.0156250s')).toBe(-1.235);
    expect(parsePhaseOffset('The following error occurred')).toBeNull();
  });
});

describe('rasters', () => {
  test('padded BGR rows become packed RGB', () => {
    // 2 × 2, stride 8: (blue, red) / (green, white)
    const bgr = new Uint8Array([255, 0, 0, 0, 0, 255, 9, 9, 0, 255, 0, 255, 255, 255, 9, 9]);
    expect([...bgrToRaster(bgr, 2, 2, 8).rgb]).toEqual([0, 0, 255, 255, 0, 0, 0, 255, 0, 255, 255, 255]);
  });
});

describe('Windows enrolment', () => {
  test('facts: TOP and BOTTOM with mode, bounds and the EDID read from the registry', async () => {
    const edids = [{ ...EDIDS[0]!, edid: Buffer.from(edidBytes('SAM', 'LH55QMR', 'H4ZR100001')).toString('base64') }, EDIDS[1]!];
    const p = new TestPlatform({ browser: 'C:\\chrome.exe', profilesDir: '/nonexistent', dataDir: '/nonexistent', serial: 'CZC1234', mac: 'aa:bb:cc:dd:ee:ff', model: 'Dell Inc. Precision 3660', host: new FakeHost([bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')], edids), run: () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    await p.refresh();
    const f = MachineFacts.parse(p.facts());
    expect(f).toMatchObject({ serial: 'CZC1234', model: 'Dell Inc. Precision 3660' });
    expect(f.os).toStartWith('Windows ');
    expect(f.monitors).toEqual([
      // registry bytes, through parseEdid
      { connector: 'TOP', mode: '1920x1080@60', bounds: { x: 0, y: -1080, w: 1920, h: 1080 }, edid: { make: 'SAM', model: 'LH55QMR', serial: 'H4ZR100001' } },
      // no registry bytes: WmiMonitorID's strings
      { connector: 'BOTTOM', mode: '1920x1080@60', bounds: { x: 0, y: 0, w: 1920, h: 1080 }, edid: { make: 'SAM', model: 'TEST PANEL', serial: 'H4ZR100002' } }
    ]);
  });

  test('facts before any enumeration still parse', () => {
    const p = make(new FakeHost([]));
    const f = MachineFacts.parse(p.facts());
    expect(f.monitors).toEqual([]);
    expect(f.model).toBeNull();
  });

  test('the enrolment code goes on every monitor, under its position name', async () => {
    const p = make(new FakeHost([bottom('\\\\.\\DISPLAY1'), top('\\\\.\\DISPLAY2')]));
    await p.showNotEnrolled({ node: 'obs-node-07', code: 'K7QX-2M4D', serial: 'CZC1234', mac: 'aa:bb:cc:dd:ee:ff', fingerprint: 'f'.repeat(64) });
    expect(p.started.map((o) => [o.connector, o.profile])).toEqual([
      ['TOP', 'not-enrolled-TOP'],
      ['BOTTOM', 'not-enrolled-BOTTOM']
    ]);
    const page = Buffer.from(p.started[0]!.url!.split(',')[1]!, 'base64').toString('utf8');
    expect(page).toContain('K7QX-2M4D');
    expect(page).toContain('obs-node-07');
    expect(page).not.toMatch(/repositor|git/i);
  });

  test('the wall setup policy allows data: pages as data:*', async () => {
    const runs: string[][] = [];
    const p = make(new FakeHost([]), runs);
    const acks = await p.apply({ outputs: [], policies: { 'ove-hwm-setup': { url_allowlist: ['data:text/html'], devtools: false, downloads: false, extensions: false, password_manager: false, first_run_prompts: false } } } as unknown as z.infer<typeof NodeSpec>, null);
    expect(acks.find((a) => a.field === 'policies')).toMatchObject({ status: 'applied' });
    expect(runs).toContainEqual(['reg', 'add', 'HKCU\\Software\\Policies\\Google\\Chrome\\URLAllowlist', '/v', '1', '/t', 'REG_SZ', '/d', 'data:*', '/f']);
  });
});
