import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { NodeFile, RoomFile, WallFile } from '@ove/spec-schema';
import { importLegacy, normaliseLive, slugify } from '../src/index.ts';
import { main } from '../src/cli.ts';

const FIX = join(import.meta.dir, 'fixtures');
const config = JSON.parse(readFileSync(join(FIX, 'config.json'), 'utf8'));
const live = normaliseLive(JSON.parse(readFileSync(join(FIX, 'live.json'), 'utf8')));
const PASSWORD = 's3cr3t-PJLINK-pw';

const load = (files: Record<string, string>, path: string) => {
  const text = files[path];
  if (text === undefined) throw new Error(`missing ${path}; have ${Object.keys(files).join(', ')}`);
  return YAML.parse(text) as Record<string, unknown>;
};

describe('importLegacy', () => {
  test('writes site, room, nodes and a wall', () => {
    const { files } = importLegacy(config, { site: 'obs', room: 'observatory-room', live });
    expect(Object.keys(files).sort()).toEqual([
      'nodes/dev-01.yaml',
      'nodes/dev-02.yaml',
      'nodes/dev-03.yaml',
      'nodes/dev-node-04.yaml',
      'rooms/observatory-room.yaml',
      'sites/obs.yaml',
      'walls/observatory.yaml'
    ]);
    for (const text of Object.values(files)) {
      expect(text.startsWith('# DRAFT')).toBe(true);
      expect(text).toContain('Needs a person:');
    }
  });

  test('site takes AUTH.BRIDGE_NAME and a placeholder fingerprint, reported as a schema warning', () => {
    const { files, warnings } = importLegacy(config, { site: 'obs', room: 'r' });
    const site = load(files, 'sites/obs.yaml');
    expect(site.name).toBe('dev');
    expect(files['sites/obs.yaml']).toContain('new certificate');
    expect(warnings.some((w) => w.startsWith('sites/obs.yaml: schema: bridges.0.fingerprint'))).toBe(true);
  });

  test('nodes are legacy, accept host or ip, and carry the display map', () => {
    const { files } = importLegacy(config, { site: 'obs', room: 'r', live });
    const n1 = NodeFile.parse(load(files, 'nodes/dev-01.yaml'));
    expect(n1).toMatchObject({ id: 'dev-01', site: 'obs', management: 'legacy', mac: '00:1b:21:aa:bb:01', ip: '10.20.0.11' });
    expect(n1.legacy).toEqual({ port: 3334, secret_ref: 'legacy/dev-01', displays: { '0': 'DP-1', '1': 'DP-2' } });
    expect(n1.outputs.map((o) => o.connector)).toEqual(['DP-1', 'DP-2']);
    expect(files['nodes/dev-01.yaml']).toContain('PLACEHOLDER');
    // dev-03 uses `host` (DeviceSchema), the others `ip` (config.example.json)
    expect(NodeFile.parse(load(files, 'nodes/dev-03.yaml')).ip).toBe('10.20.0.13');
    expect(files['nodes/dev-01.yaml']).toContain('tags (map by hand');
    expect(files['nodes/dev-01.yaml']).toContain('cluster-01');
  });

  test('ids are slugified with a warning', () => {
    const { files, warnings } = importLegacy(config, { site: 'Observatory Site', room: 'Main Room' });
    expect(files['nodes/dev-node-04.yaml']).toBeDefined();
    expect(files['sites/observatory-site.yaml']).toBeDefined();
    expect(files['rooms/main-room.yaml']).toBeDefined();
    expect(warnings).toContain('node id "Dev_Node 04" is not lower-case kebab; using "dev-node-04"');
    expect(warnings).toContain('site id "Observatory Site" is not lower-case kebab; using "observatory-site"');
    expect(slugify('A__b  C-')).toBe('a-b-c');
    expect(slugify('***')).toBe('unnamed');
  });

  test('colliding ids get a suffix', () => {
    const cfg = structuredClone(config);
    cfg.HARDWARE.DEVICES.push({ ...cfg.HARDWARE.DEVICES[0], id: 'DEV-01' });
    const { files, warnings } = importLegacy(cfg, { site: 'obs', room: 'r' });
    expect(files['nodes/dev-01-2.yaml']).toBeDefined();
    expect(warnings.some((w) => w.includes('collides'))).toBe(true);
  });

  test('mdc and pjlink devices become panels; the password never reaches files or warnings', () => {
    const { files, warnings, secrets } = importLegacy(config, { site: 'obs', room: 'observatory-room', live });
    const room = RoomFile.parse(load(files, 'rooms/observatory-room.yaml'));
    expect(room.panels.map((p) => [p.id, p.protocol])).toEqual([
      ['dev-sc-01', 'mdc'],
      ['dev-sc-02', 'mdc'],
      ['dev-sc-03', 'mdc'],
      ['dev-sc-04', 'mdc'],
      ['proj-01', 'pjlink'],
      ['proj-02', 'pjlink']
    ]);
    const proj = room.panels.find((p) => p.id === 'proj-01')!;
    expect(proj).toMatchObject({ host: '10.20.2.1', port: 4352, secret_ref: 'pjlink/proj-01' });
    expect(room.panels.find((p) => p.id === 'proj-02')!.secret_ref).toBeUndefined();
    expect(secrets).toEqual([{ ref: 'pjlink/proj-01', device: 'proj-01', value: PASSWORD }]);
    for (const text of Object.values(files)) expect(text).not.toContain(PASSWORD);
    for (const w of warnings) expect(w).not.toContain(PASSWORD);
    // The old bridge's ove-core key is not carried either.
    for (const text of Object.values(files)) expect(text).not.toContain('old-bridge-api-key-0001');
  });

  test('tags are listed for a person, not mapped', () => {
    const { files } = importLegacy(config, { site: 'obs', room: 'r' });
    const room = files['rooms/r.yaml']!;
    expect(room).toContain('not mapped automatically');
    expect(room).toContain('#       proj-01: projectors, lab');
    expect(YAML.stringify(load(files, 'rooms/r.yaml'))).not.toContain('cluster-01');
  });

  test('POWER_MODE.SCHEDULE becomes the weekly schedule, flagged CONFIRM', () => {
    const { files } = importLegacy(config, { site: 'obs', room: 'r' });
    const room = RoomFile.parse(load(files, 'rooms/r.yaml'));
    expect(room.schedule.weekly).toEqual([{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], on: '09:00', off: '18:00' }]);
    expect(files['rooms/r.yaml']).toMatch(/# CONFIRM: imported from the legacy power schedule[^\n]*\nschedule:/);
  });

  test('schedule index 0 is Sunday', () => {
    const cfg = structuredClone(config);
    cfg.POWER_MODE.SCHEDULE.schedule = [true, false, false, false, false, false, true];
    delete cfg.POWER;
    const room = RoomFile.parse(load(importLegacy(cfg, { site: 'obs', room: 'r' }).files, 'rooms/r.yaml'));
    expect(room.schedule.weekly[0]!.days).toEqual(['sat', 'sun']);
  });

  test('live Vizzy URLs fill wall positions', () => {
    const { files, warnings } = importLegacy(config, { site: 'obs', room: 'observatory-room', live });
    const wall = WallFile.parse({ ...load(files, 'walls/observatory.yaml'), policy: 'wall-default' });
    expect(wall.room).toBe('observatory-room');
    expect(wall.positions).toEqual({ '1:1': 'dev-01/DP-1', '2:1': 'dev-01/DP-2', '3:1': 'dev-02/DP-1', '1:2': 'dev-03/DP-1' });
    expect(wall.grid).toEqual({ cols: 3, rows: 2 });
    expect(wall.url_template).toBe('https://vizzy.example/wall/?w=observatory&c={c}&r={r}');
    expect(load(files, 'rooms/observatory-room.yaml').walls).toEqual(['observatory']);
    // the non-Vizzy URL is kept as a note on the node, not a position
    expect(files['nodes/dev-node-04.yaml']).toContain('https://example.org/dashboard');
    expect(warnings.some((w) => w.startsWith('walls/observatory.yaml: schema: policy'))).toBe(true);
  });

  test('without live configs, HARDWARE.GEOMETRY gives a wall flagged CONFIRM', () => {
    const { files } = importLegacy(config, { site: 'obs', room: 'r' });
    const wall = load(files, 'walls/r-wall.yaml');
    expect(wall.positions).toEqual({ '1:1': 'dev-01/DP-1', '2:1': 'dev-02/DP-1', '1:2': 'dev-03/DP-1', '2:2': 'dev-node-04/DP-1' });
    expect(files['walls/r-wall.yaml']).toContain('CONFIRM');
    const room = RoomFile.parse(load(files, 'rooms/r.yaml'));
    expect(room.panels[0]!.position).toEqual({ wall: 'r-wall', c: 1, r: 1 });
  });

  test('HARDWARE.GEOMETRY in the BoundsSchema shape is understood too', () => {
    const cfg = structuredClone(config);
    cfg.HARDWARE.GEOMETRY.displays = [{ rendererId: 'dev-sc-01', deviceId: 'dev-01', displayId: 0, row: 1, column: 2 }];
    const wall = load(importLegacy(cfg, { site: 'obs', room: 'r' }).files, 'walls/r-wall.yaml');
    expect(wall.positions).toEqual({ '2:1': 'dev-01/DP-1' });
  });

  test('config.example.json shape with empty fields still yields drafts plus warnings', () => {
    const cfg = structuredClone(config);
    for (const d of cfg.HARDWARE.DEVICES) {
      if ('ip' in d) d.ip = '';
      d.mac = '';
    }
    delete cfg.HARDWARE.GEOMETRY;
    const { files, warnings } = importLegacy(cfg, { site: 'obs' });
    expect(files['rooms/obs-room.yaml']).toBeDefined();
    expect(warnings).toContain('node dev-01: no MAC in the legacy config (needed for Wake-on-LAN)');
    expect(warnings.some((w) => w.startsWith('nodes/dev-01.yaml: schema: mac'))).toBe(true);
    expect(Object.keys(files).some((f) => f.startsWith('walls/'))).toBe(false);
  });

  test('rejects something that is not a bridge config', () => {
    expect(() => importLegacy({ foo: 1 }, { site: 'obs' })).toThrow('not an ove-bridge config.json');
  });
});

describe('normaliseLive', () => {
  test('accepts {displayId,url}[], GET /browsers/config and GET /browsers shapes', () => {
    expect(live['dev-02']).toEqual([{ displayId: 0, url: 'https://vizzy.example/wall/?w=observatory&c=3&r=1' }]);
    expect(live['dev-03']).toEqual([{ displayId: 0, url: 'https://vizzy.example/wall/?w=observatory&c=1&r=2' }]);
    expect(normaliseLive({ a: ['', 'https://x/'] })).toEqual({ a: [{ displayId: 1, url: 'https://x/' }] });
  });
});

describe('cli', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const capture = (fn: () => number) => {
    const out: string[] = [];
    const err: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => out.push(a.join(' '));
    console.error = (...a: unknown[]) => err.push(a.join(' '));
    try {
      return { code: fn(), out: out.join('\n'), err: err.join('\n') };
    } finally {
      console.log = log;
      console.error = error;
    }
  };

  test('writes drafts, prints secrets to stdout only, refuses non-empty dirs without --force', () => {
    dir = mkdtempSync(join(tmpdir(), 'import-legacy-'));
    const out = join(dir, 'out');
    const args = ['--config', join(FIX, 'config.json'), '--site', 'obs', '--room', 'observatory-room', '--live', join(FIX, 'live.json'), '--out', out];
    const r = capture(() => main(args));
    expect(r.code).toBe(0);
    expect(r.out).toContain(`pjlink/proj-01\t${PASSWORD}`);
    expect(r.err).not.toContain(PASSWORD);
    expect(readdirSync(out).sort()).toEqual(['nodes', 'rooms', 'sites', 'walls']);
    const all = ['nodes', 'rooms', 'sites', 'walls'].flatMap((d) => readdirSync(join(out, d)).map((f) => readFileSync(join(out, d, f), 'utf8')));
    expect(all).toHaveLength(7);
    for (const text of all) expect(text).not.toContain(PASSWORD);

    expect(capture(() => main(args)).code).toBe(1);
    expect(capture(() => main([...args, '--force'])).code).toBe(0);
  });

  test('refuses a non-empty directory and missing arguments', () => {
    dir = mkdtempSync(join(tmpdir(), 'import-legacy-'));
    mkdirSync(join(dir, 'x'));
    writeFileSync(join(dir, 'x', 'keep'), '');
    const r = capture(() => main(['--config', join(FIX, 'config.json'), '--site', 'obs', '--out', join(dir, 'x')]));
    expect(r.code).toBe(1);
    expect(r.err).toContain('refusing');
    expect(capture(() => main(['--site', 'obs'])).code).toBe(2);
  });
});
