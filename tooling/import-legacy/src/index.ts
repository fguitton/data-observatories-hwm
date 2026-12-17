// One-off importer (10-transition.md §6): one ove-bridge config.json -> DRAFT desired-state YAML for review.
// Writes draft files only, for review before import. Secrets (auth.password) never reach `files` or `warnings`.
import YAML from 'yaml';
import { z } from 'zod';
import { NodeFile, RoomFile, SiteFile, WallFile } from '@ove/spec-schema';

export type LiveBrowsers = Record<string, { displayId: number; url: string }[]>;

export type ImportOptions = {
  site: string;
  room?: string;
  /** Per legacy device id: the client's browser config as `{ displayId, url }`. */
  live?: LiveBrowsers;
};

export type ImportedSecret = { ref: string; device: string; value: string };

export type ImportResult = {
  files: Record<string, string>;
  warnings: string[];
  /** For the operator to load into the controller. Never written to disk by the CLI. */
  secrets: ImportedSecret[];
};

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const TODO = 'TODO';
const PLACEHOLDER_FINGERPRINT = 'sha256:TODO-new-bridge-certificate';
const PLACEHOLDER_MODE = '1920x1080@60';
// node-schedule dayOfWeek, as the legacy power scheduler uses it: index 0 is Sunday.
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

const LegacyDevice = z.looseObject({
  id: z.string().min(1),
  description: z.string().optional(),
  host: z.string().optional(),
  ip: z.string().optional(),
  port: z.number().optional(),
  protocol: z.string().optional(),
  type: z.string(),
  mac: z.string().optional(),
  tags: z.array(z.string()).optional(),
  auth: z.union([z.looseObject({ password: z.string() }), z.boolean(), z.null()]).optional()
});
type LegacyDevice = z.infer<typeof LegacyDevice>;

const LegacySchedule = z.looseObject({
  wake: z.string().nullable().optional(),
  sleep: z.string().nullable().optional(),
  schedule: z.array(z.boolean()).optional()
});
const LegacyPower = z.looseObject({ MODE: z.string().optional(), SCHEDULE: LegacySchedule.optional() });

// Both shapes seen in next-ove: BoundsSchema (hardware.ts) and config.example.json.
const GeometryBounds = z.looseObject({ rendererId: z.string(), deviceId: z.string(), displayId: z.union([z.number(), z.string()]), row: z.number(), column: z.number() });
const GeometryExample = z.looseObject({
  displayId: z.string(),
  renderer: z.looseObject({ deviceId: z.string(), displayId: z.union([z.number(), z.string()]) }),
  row: z.number(),
  column: z.number()
});
const Geometry = z.looseObject({ rows: z.number().optional(), columns: z.number().optional(), displays: z.array(z.unknown()).optional() });

const LegacyConfig = z.looseObject({
  AUTH: z.looseObject({ BRIDGE_NAME: z.string().optional(), NAME: z.string().optional() }).optional(),
  POWER_MODE: LegacyPower.optional(),
  POWER: LegacyPower.optional(),
  HARDWARE: z.looseObject({ DEVICES: z.array(z.unknown()), GEOMETRY: z.unknown().optional() })
});

export function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 128);
  return slug === '' ? 'unnamed' : slug;
}

type Annotation = { path: (string | number)[]; comment: string; before?: boolean };
type Draft = { path: string; schema: z.ZodType; data: Record<string, unknown>; header: string[]; notes: Annotation[] };

export function importLegacy(config: unknown, opts: ImportOptions): ImportResult {
  const warnings: string[] = [];
  const secrets: ImportedSecret[] = [];
  const parsed = LegacyConfig.safeParse(config);
  if (!parsed.success) {
    throw new Error(`not an ove-bridge config.json: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  const cfg = parsed.data;

  const id = (raw: string, what: string, taken?: Set<string>): string => {
    let out = slugify(raw);
    if (out !== raw) warnings.push(`${what} id "${raw}" is not lower-case kebab; using "${out}"`);
    if (taken) {
      if (taken.has(out)) {
        let n = 2;
        while (taken.has(`${out}-${n}`)) n++;
        warnings.push(`${what} id "${out}" collides with another; using "${out}-${n}"`);
        out = `${out}-${n}`;
      }
      taken.add(out);
    }
    return out;
  };

  const siteId = id(opts.site, 'site');
  const roomId = opts.room !== undefined ? id(opts.room, 'room') : `${siteId}-room`;
  if (opts.room === undefined) warnings.push(`no --room given; using "${roomId}"`);

  // Devices
  const devices: LegacyDevice[] = [];
  cfg.HARDWARE.DEVICES.forEach((raw, i) => {
    const d = LegacyDevice.safeParse(raw);
    if (!d.success) {
      warnings.push(`HARDWARE.DEVICES[${i}] skipped: ${d.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
      return;
    }
    devices.push(d.data);
  });

  const nodeIds = new Map<string, string>();
  const panelIds = new Map<string, string>();
  const takenNodes = new Set<string>();
  const takenPanels = new Set<string>();
  for (const d of devices) {
    if (d.type === 'node') nodeIds.set(d.id, id(d.id, 'node', takenNodes));
    else if (d.type === 'mdc' || d.type === 'pjlink') panelIds.set(d.id, id(d.id, 'panel', takenPanels));
    else warnings.push(`device "${d.id}" has unknown type "${d.type}"; skipped`);
  }

  // Geometry (optional): screen positions per node display and per panel.
  type GeoEntry = { panel: string; node: string; displayId: number; c: number; r: number };
  const geo: GeoEntry[] = [];
  let geoGrid: { cols?: number; rows?: number } = {};
  if (cfg.HARDWARE.GEOMETRY !== undefined) {
    const g = Geometry.safeParse(cfg.HARDWARE.GEOMETRY);
    if (!g.success) warnings.push('HARDWARE.GEOMETRY not understood; ignored');
    else {
      geoGrid = { cols: g.data.columns, rows: g.data.rows };
      for (const raw of g.data.displays ?? []) {
        const a = GeometryBounds.safeParse(raw);
        const b = GeometryExample.safeParse(raw);
        let panel: string, node: string, displayId: number, c: number, r: number;
        if (a.success) [panel, node, displayId, c, r] = [a.data.rendererId, a.data.deviceId, Number(a.data.displayId), a.data.column, a.data.row];
        else if (b.success) [panel, node, displayId, c, r] = [b.data.displayId, b.data.renderer.deviceId, Number(b.data.renderer.displayId), b.data.column, b.data.row];
        else {
          warnings.push('a HARDWARE.GEOMETRY display entry was not understood; ignored');
          continue;
        }
        if (!Number.isInteger(displayId)) continue;
        geo.push({ panel, node, displayId, c, r });
      }
    }
  }

  // Live browser configs, keyed by legacy device id (or already-slugified id).
  const liveFor = (legacyId: string) => opts.live?.[legacyId] ?? opts.live?.[nodeIds.get(legacyId) ?? ''];
  for (const k of Object.keys(opts.live ?? {})) {
    if (!nodeIds.has(k) && ![...nodeIds.values()].includes(k)) warnings.push(`live browser config for "${k}" matches no node device; ignored`);
  }

  // Display -> connector per node. Placeholder naming: displays sorted, DP-1, DP-2, ...
  const displayMap = new Map<string, Map<number, string>>();
  const displaySource = new Map<string, string>();
  for (const d of devices) {
    if (d.type !== 'node') continue;
    const live = liveFor(d.id);
    let ids: number[];
    if (live && live.length > 0) {
      ids = live.map((b) => b.displayId);
      displaySource.set(d.id, 'live browser config');
    } else if (geo.some((e) => e.node === d.id)) {
      ids = geo.filter((e) => e.node === d.id).map((e) => e.displayId);
      displaySource.set(d.id, 'HARDWARE.GEOMETRY');
    } else {
      ids = [0];
      displaySource.set(d.id, 'nothing (assumed one display, id 0)');
    }
    const sorted = [...new Set(ids)].sort((a, b) => a - b);
    displayMap.set(d.id, new Map(sorted.map((x, i) => [x, `DP-${i + 1}`])));
  }

  // Walls from live Vizzy URLs (w, c, r).
  type WallDraft = { name: string; template?: string; positions: Map<string, string>; source: string; cols: number; rows: number };
  const walls = new Map<string, WallDraft>();
  const nodeUrls = new Map<string, { displayId: number; url: string }[]>();
  const place = (wall: WallDraft, c: number, r: number, target: string, origin: string) => {
    const key = `${c}:${r}`;
    const prev = wall.positions.get(key);
    if (prev !== undefined && prev !== target) {
      warnings.push(`wall position ${key} claimed by both ${prev} and ${target} (${origin}); kept ${prev}`);
      return;
    }
    wall.positions.set(key, target);
    wall.cols = Math.max(wall.cols, c);
    wall.rows = Math.max(wall.rows, r);
  };
  for (const d of devices) {
    if (d.type !== 'node') continue;
    const nid = nodeIds.get(d.id)!;
    for (const b of liveFor(d.id) ?? []) {
      (nodeUrls.get(nid) ?? nodeUrls.set(nid, []).get(nid)!).push(b);
      let u: URL;
      try {
        u = new URL(b.url);
      } catch {
        warnings.push(`node ${nid} display ${b.displayId}: URL is not parseable; no wall position`);
        continue;
      }
      const w = u.searchParams.get('w');
      const c = Number(u.searchParams.get('c'));
      const r = Number(u.searchParams.get('r'));
      if (!w || !Number.isInteger(c) || !Number.isInteger(r) || c < 1 || r < 1) continue;
      const wid = id(w, 'wall');
      const wall: WallDraft = walls.get(wid) ?? { name: w, positions: new Map(), source: 'live browser configs', cols: 0, rows: 0 };
      walls.set(wid, wall);
      wall.template ??= b.url.replace(/([?&])c=[^&#]*/, '$1c={c}').replace(/([?&])r=[^&#]*/, '$1r={r}');
      place(wall, c, r, `${nid}/${displayMap.get(d.id)!.get(b.displayId)}`, 'live');
    }
  }

  // Geometry fills a wall only when it is unambiguous: no live wall, or exactly one.
  let geoWall: string | undefined;
  if (geo.length > 0) {
    if (walls.size === 0) {
      geoWall = `${roomId}-wall`;
      walls.set(geoWall, { name: geoWall, positions: new Map(), source: 'HARDWARE.GEOMETRY', cols: 0, rows: 0 });
    } else if (walls.size === 1) geoWall = [...walls.keys()][0]!;
    else warnings.push('HARDWARE.GEOMETRY ignored: live configs name more than one wall');
  }
  if (geoWall !== undefined) {
    const wall = walls.get(geoWall)!;
    for (const e of geo) {
      const nid = nodeIds.get(e.node);
      const conn = displayMap.get(e.node)?.get(e.displayId);
      if (nid === undefined || conn === undefined) {
        warnings.push(`HARDWARE.GEOMETRY ${e.c}:${e.r}: renderer ${e.node} display ${e.displayId} not found among node outputs; skipped`);
        continue;
      }
      if (wall.source === 'live browser configs') {
        const have = wall.positions.get(`${e.c}:${e.r}`);
        if (have !== undefined && have !== `${nid}/${conn}`) warnings.push(`HARDWARE.GEOMETRY puts ${nid}/${conn} at ${e.c}:${e.r} but the live config has ${have}`);
        continue;
      }
      place(wall, e.c, e.r, `${nid}/${conn}`, 'HARDWARE.GEOMETRY');
    }
    if (wall.source === 'HARDWARE.GEOMETRY') {
      wall.cols = Math.max(wall.cols, geoGrid.cols ?? 0);
      wall.rows = Math.max(wall.rows, geoGrid.rows ?? 0);
    }
  }

  const drafts: Draft[] = [];

  // Site
  const bridgeName = cfg.AUTH?.BRIDGE_NAME ?? cfg.AUTH?.NAME;
  if (bridgeName === undefined) warnings.push('AUTH.BRIDGE_NAME missing; site name left as TODO');
  drafts.push({
    path: `sites/${siteId}.yaml`,
    schema: SiteFile,
    data: {
      id: siteId,
      name: bridgeName ?? TODO,
      bridges: [{ id: `${siteId}-bridge`, fingerprint: PLACEHOLDER_FINGERPRINT, segments: [] }]
    },
    header: [
      `site name from AUTH.BRIDGE_NAME "${bridgeName ?? ''}": replace with the site's real name`,
      'bridge fingerprint: the new site bridge needs a new certificate; paste its fingerprint (the old bridge has none)',
      'bridge segments: list the VLANs the bridge serves',
      'time_source, maintenance_windows: not in the legacy config'
    ],
    notes: [{ path: ['bridges', 0, 'fingerprint'], comment: ' TODO: fingerprint of the new bridge certificate' }]
  });

  // Nodes
  for (const d of devices) {
    if (d.type !== 'node') continue;
    const nid = nodeIds.get(d.id)!;
    const host = d.host || d.ip || '';
    const mac = normaliseMac(d.mac ?? '');
    const displays = displayMap.get(d.id)!;
    if (!host) warnings.push(`node ${nid}: no host/ip in the legacy config`);
    if (!mac) warnings.push(`node ${nid}: no MAC in the legacy config (needed for Wake-on-LAN)`);
    if (d.auth && typeof d.auth === 'object') warnings.push(`node ${nid}: legacy auth ignored; set a new legacy-only key as secret legacy/${nid}`);
    const outputs = [...displays.values()].map((connector) => ({ connector, mode: PLACEHOLDER_MODE }));
    const urls = nodeUrls.get(nid) ?? [];
    const header = [
      `legacy device "${d.id}"${d.description ? ` (${d.description})` : ''}`,
      `tags (map by hand to rooms and walls; no automatic mapping): ${(d.tags ?? []).join(', ') || '(none)'}`,
      'serial, segment, model, image_ring: not in the legacy config',
      `outputs and legacy.displays derived from ${displaySource.get(d.id)}: connector names DP-<n> are placeholders; check each displayId against the real connector`,
      `output modes are placeholders (${PLACEHOLDER_MODE})`,
      `legacy.secret_ref legacy/${nid}: rotate the key on the client (10-transition.md §3, precondition 2) and load it into the controller`
    ];
    for (const u of urls) header.push(`live browser config: display ${u.displayId} -> ${u.url}`);
    drafts.push({
      path: `nodes/${nid}.yaml`,
      schema: NodeFile,
      data: {
        id: nid,
        site: siteId,
        management: 'legacy',
        serial: TODO,
        mac: mac || TODO,
        ...(host ? { ip: host } : {}),
        segment: TODO,
        model: TODO,
        outputs,
        image_ring: TODO,
        legacy: {
          port: d.port ?? 3334,
          secret_ref: `legacy/${nid}`,
          displays: Object.fromEntries([...displays].map(([k, v]) => [String(k), v]))
        }
      },
      header,
      notes: [{ path: ['legacy', 'displays'], comment: ' PLACEHOLDER: ove-client displayId -> connector; check on the node', before: true }]
    });
  }

  // Room: panels and schedule
  const panels: Record<string, unknown>[] = [];
  const panelNotes: Annotation[] = [];
  const roomHeader: string[] = [`room name: replace "${roomId}" with the real name`];
  devices
    .filter((d) => d.type === 'mdc' || d.type === 'pjlink')
    .forEach((d) => {
      const pid = panelIds.get(d.id)!;
      const host = d.host || d.ip || '';
      if (!host) warnings.push(`panel ${pid}: no host/ip in the legacy config`);
      const p: Record<string, unknown> = { id: pid, model: TODO, protocol: d.type, host };
      if (d.port !== undefined) p.port = d.port;
      if (d.auth && typeof d.auth === 'object') {
        p.secret_ref = `${d.type}/${pid}`;
        secrets.push({ ref: `${d.type}/${pid}`, device: d.id, value: d.auth.password });
      } else if (d.auth === true) {
        p.secret_ref = `${d.type}/${pid}`;
        warnings.push(`panel ${pid}: legacy auth is "true" but no password is in the config; load ${d.type}/${pid} by hand`);
      }
      const g = geo.find((e) => e.panel === d.id);
      if (g && geoWall !== undefined) p.position = { wall: geoWall, c: g.c, r: g.r };
      const i = panels.push(p) - 1;
      panelNotes.push({
        path: ['panels', i],
        comment: ` legacy "${d.id}"${d.description ? ` (${d.description})` : ''}; tags: ${(d.tags ?? []).join(', ') || '(none)'}`,
        before: true
      });
    });
  if (panels.length > 0) {
    roomHeader.push('panels: model is TODO (a key of models.yaml); add mdc_id, input and position where missing');
    if (devices.some((d) => (d.type === 'mdc' || d.type === 'pjlink') && d.port === undefined)) roomHeader.push('panels without port use the protocol default');
    if (secrets.length > 0) roomHeader.push('secret_ref values name secrets printed once by the importer: load them into the controller\'s secrets, never into the configuration');
  }
  if (geoWall !== undefined && panels.some((p) => p.position)) roomHeader.push(`panel positions from HARDWARE.GEOMETRY on wall ${geoWall}: CONFIRM`);
  const tagLines = devices.filter((d) => (d.tags ?? []).length > 0).map((d) => `  ${d.id}: ${(d.tags ?? []).join(', ')}`);
  if (tagLines.length > 0) roomHeader.push('legacy tags, for a person to map to rooms and walls (free text; not mapped automatically):', ...tagLines);

  const power = cfg.POWER_MODE ?? cfg.POWER;
  const schedKey = (s: z.infer<typeof LegacySchedule>) => JSON.stringify([hhmm(s.wake), hhmm(s.sleep), s.schedule]);
  if (cfg.POWER_MODE?.SCHEDULE && cfg.POWER?.SCHEDULE && schedKey(cfg.POWER_MODE.SCHEDULE) !== schedKey(cfg.POWER.SCHEDULE)) {
    warnings.push('POWER_MODE.SCHEDULE and POWER.SCHEDULE differ; used POWER_MODE.SCHEDULE');
  }
  const weekly: { days: string[]; on: string; off: string }[] = [];
  const roomNotes: Annotation[] = [...panelNotes];
  const sched = power?.SCHEDULE;
  if (sched) {
    const on = hhmm(sched.wake);
    const off = hhmm(sched.sleep);
    const days = (sched.schedule ?? []).flatMap((enabled, i) => (enabled && WEEKDAYS[i] ? [WEEKDAYS[i]] : []));
    const order = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    days.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    if (sched.wake && on === undefined) warnings.push(`schedule wake "${sched.wake}" not understood`);
    if (sched.sleep && off === undefined) warnings.push(`schedule sleep "${sched.sleep}" not understood`);
    if (on !== undefined && off !== undefined && days.length > 0) weekly.push({ days, on, off });
    else warnings.push('legacy schedule incomplete (wake, sleep or days missing); room schedule left empty');
    const mode = power?.MODE;
    roomNotes.push({
      path: ['schedule'],
      comment: ` CONFIRM: imported from the legacy power schedule (mode was "${mode ?? 'unknown'}"${mode === 'manual' ? ', so it was not running' : ''}); timezone assumed`,
      before: true
    });
    roomHeader.push('schedule: CONFIRM days, times and timezone (the legacy bridge used its host clock)');
  }
  const wallIds = [...walls.keys()];
  drafts.push({
    path: `rooms/${roomId}.yaml`,
    schema: RoomFile,
    data: {
      id: roomId,
      site: siteId,
      name: roomId,
      walls: wallIds,
      ...(sched ? { schedule: { timezone: 'Europe/London', weekly } } : {}),
      panels
    },
    header: roomHeader,
    notes: roomNotes
  });

  // Walls
  for (const [wid, w] of walls) {
    const positions = Object.fromEntries(
      [...w.positions].sort(([a], [b]) => {
        const [ac, ar] = a.split(':').map(Number) as [number, number];
        const [bc, br] = b.split(':').map(Number) as [number, number];
        return ar - br || ac - bc;
      })
    );
    const expected = w.cols * w.rows;
    const header = [
      `positions from ${w.source}: CONFIRM each one`,
      `name: replace "${w.name}" with the real name`,
      'screen_px, screen_mm: placeholders / not in the legacy config',
      'policy: TODO (a file in policies/)'
    ];
    if (w.positions.size < expected) header.push(`only ${w.positions.size} of ${expected} positions are known: fill the rest`);
    if (!w.template) header.push('url_template: TODO (no live Vizzy URL seen)');
    drafts.push({
      path: `walls/${wid}.yaml`,
      schema: WallFile,
      data: {
        id: wid,
        room: roomId,
        name: w.name,
        grid: { cols: Math.max(w.cols, 1), rows: Math.max(w.rows, 1) },
        screen_px: { w: 1920, h: 1080 },
        url_template: w.template ?? `https://TODO.example/wall/?w=${wid}&c={c}&r={r}`,
        policy: TODO,
        positions
      },
      header,
      notes: [{ path: ['screen_px'], comment: ' PLACEHOLDER', before: true }]
    });
  }

  // Render, then validate what a person would commit.
  const files: Record<string, string> = {};
  for (const draft of drafts) {
    const text = render(draft);
    files[draft.path] = text;
    const todos = (text.match(/\bTODO\b/g) ?? []).length;
    if (todos > 0) warnings.push(`${draft.path}: ${todos} TODO placeholder(s) for a person`);
    const check = draft.schema.safeParse(YAML.parse(text));
    if (!check.success) {
      for (const issue of check.error.issues) warnings.push(`${draft.path}: schema: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
    }
  }
  for (const d of drafts) {
    const fid = d.data.id;
    if (typeof fid === 'string' && !ID_RE.test(fid)) warnings.push(`${d.path}: id "${fid}" is still not a valid id`);
  }
  return { files, warnings, secrets };
}

function normaliseMac(mac: string): string {
  const hex = mac.toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12) return mac.trim().toLowerCase();
  return hex.match(/../g)!.join(':');
}

function hhmm(t: string | null | undefined): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t ?? '');
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return undefined;
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

function render(d: Draft): string {
  const doc = new YAML.Document(d.data);
  doc.commentBefore = [
    ' DRAFT: generated by tooling/import-legacy from an ove-bridge config.json (10-transition.md §6).',
    ' Review every line before committing. Search for TODO, PLACEHOLDER and CONFIRM.',
    ' Needs a person:',
    ...d.header.map((h) => (h.startsWith('  ') ? `       ${h.trim()}` : `   - ${h}`))
  ].join('\n');
  for (const note of d.notes) {
    if (note.before) {
      const parent = note.path.length > 1 ? doc.getIn(note.path.slice(0, -1), true) : doc.contents;
      const last = note.path[note.path.length - 1];
      if (YAML.isMap(parent)) {
        const pair = parent.items.find((p) => YAML.isScalar(p.key) && p.key.value === last);
        if (pair && YAML.isScalar(pair.key)) pair.key.commentBefore = note.comment;
      } else if (YAML.isSeq(parent) && typeof last === 'number') {
        const item = parent.items[last];
        if (YAML.isNode(item)) item.commentBefore = note.comment;
      }
    } else {
      const node = doc.getIn(note.path, true);
      if (YAML.isScalar(node)) node.comment = note.comment;
    }
  }
  YAML.visit(doc, {
    Scalar(_k, node) {
      // Quote anything YAML 1.1 readers could take for a number or time (MACs, HH:MM, c:r keys).
      if (typeof node.value === 'string' && /^[0-9a-f:.]+$/i.test(node.value) && /[:.]/.test(node.value)) node.type = 'QUOTE_DOUBLE';
    },
    Seq(_k, node) {
      if (node.items.every((i) => YAML.isScalar(i))) node.flow = true;
    }
  });
  return doc.toString({ lineWidth: 0 });
}

/**
 * Accepts, per device id, any of: `{ displayId, url }[]`; the client's `GET /browsers/config`
 * (`string[]`, index = displayId); or its `GET /browsers` (`{ [browserId]: { displayId, url } }`).
 */
export function normaliseLive(raw: unknown): LiveBrowsers {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('live browser file must be an object keyed by device id');
  const out: LiveBrowsers = {};
  for (const [dev, v] of Object.entries(raw)) {
    const list: { displayId: number; url: string }[] = [];
    const push = (displayId: unknown, url: unknown) => {
      if (typeof displayId === 'number' && Number.isInteger(displayId) && typeof url === 'string' && url !== '') list.push({ displayId, url });
    };
    if (Array.isArray(v)) {
      v.forEach((e, i) => {
        if (typeof e === 'string') push(i, e);
        else if (e && typeof e === 'object') push((e as Record<string, unknown>).displayId, (e as Record<string, unknown>).url);
      });
    } else if (v && typeof v === 'object') {
      for (const e of Object.values(v)) if (e && typeof e === 'object') push((e as Record<string, unknown>).displayId, (e as Record<string, unknown>).url);
    }
    out[dev] = list;
  }
  return out;
}
