// Checks a configuration before it is stored: each object against its schema, then the references between objects
// (ids, sites, rooms, walls, positions, models, rings, key fingerprints). A configuration that fails any check is
// refused whole, and the one in use stays.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ConfigBundle, CONFIG_LISTS, type DesiredState } from '@ove/spec-schema';

/** One problem, by object (`sites/sim-site`, `images`) and field path. */
export type ConfigIssue = { object: string; path: string; message: string };
export type ValidateResult = { ok: true; bundle: ConfigBundle; state: DesiredState } | { ok: false; issues: ConfigIssue[] };

/** Validates a whole configuration (as imported, or as it would be after an edit). */
export function validateBundle(raw: unknown, revision: string): ValidateResult {
  const r = ConfigBundle.safeParse(raw);
  if (!r.success) {
    const src = (raw ?? {}) as Record<string, unknown>;
    return {
      ok: false,
      issues: r.error.issues.map((i) => {
        const [list, index, ...rest] = i.path as (string | number)[];
        if ((CONFIG_LISTS as readonly string[]).includes(String(list)) && typeof index === 'number') {
          const id = (src[String(list)] as { id?: unknown }[] | undefined)?.[index]?.id;
          return { object: `${String(list)}/${typeof id === 'string' ? id : `#${index + 1}`}`, path: rest.join('.'), message: i.message };
        }
        return { object: list === undefined ? 'configuration' : String(list), path: [index, ...rest].filter((x) => x !== undefined).join('.'), message: i.message };
      })
    };
  }
  const state: DesiredState = { revision, ...r.data };
  const issues = crossCheck(state);
  return issues.length ? { ok: false, issues } : { ok: true, bundle: r.data, state };
}

const readYaml = (path: string): unknown => parseYaml(readFileSync(path, 'utf8'));

/**
 * Reads a configuration to import from a file (YAML or JSON, the whole configuration) or from a folder laid out as
 * `sites/*.yaml`, `rooms/*.yaml`, `walls/*.yaml`, `nodes/*.yaml`, `policies/*.yaml`, `images.yaml` and `models.yaml`
 * (the spec's example). Nothing is checked here: import it, and the controller validates it.
 */
export function readConfigFrom(path: string): unknown {
  if (!statSync(path).isDirectory()) return readYaml(path);
  const out: Record<string, unknown> = {};
  for (const list of CONFIG_LISTS) {
    const dir = join(path, list);
    out[list] = existsSync(dir) ? readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => readYaml(join(dir, f))) : [];
  }
  for (const one of ['images', 'models']) if (existsSync(join(path, `${one}.yaml`))) out[one] = readYaml(join(path, `${one}.yaml`));
  return out;
}

/** References between objects. */
export function crossCheck(s: DesiredState): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const add = (object: string, path: string, message: string) => issues.push({ object, path, message });
  const sites = new Set(s.sites.map((x) => x.id));
  const rooms = new Map(s.rooms.map((x) => [x.id, x]));
  const walls = new Map(s.walls.map((x) => [x.id, x]));
  const nodes = new Map(s.nodes.map((x) => [x.id, x]));
  const policies = new Set(s.policies.map((x) => x.id));
  const allIds = new Map<string, string>();
  const unique = (id: string, file: string) => {
    const prev = allIds.get(id);
    if (prev) add(file, 'id', `id "${id}" also used in ${prev}`);
    else allIds.set(id, file);
  };
  for (const x of s.sites) {
    unique(x.id, `sites/${x.id}`);
    for (const b of x.bridges) unique(b.id, `sites/${x.id}`);
  }
  const fingerprints = new Map<string, string>();
  const fp = (f: string | undefined, file: string) => {
    if (!f) return;
    const prev = fingerprints.get(f);
    if (prev) add(file, 'fingerprint', `key fingerprint also used by ${prev}`);
    else fingerprints.set(f, file);
  };
  for (const x of s.sites) for (const b of x.bridges) fp(b.fingerprint, `sites/${x.id}`);

  for (const r of s.rooms) {
    const file = `rooms/${r.id}`;
    unique(r.id, file);
    if (!sites.has(r.site)) add(file, 'site', `unknown site "${r.site}"`);
    for (const w of r.walls) if (!walls.has(w)) add(file, 'walls', `unknown wall "${w}"`);
    const seenPos = new Set<string>();
    r.panels.forEach((p, i) => {
      unique(p.id, file);
      const model = s.models.panels[p.model];
      if (!model) add(file, `panels.${i}.model`, `unknown panel model "${p.model}"`);
      else if (model.protocol !== p.protocol) add(file, `panels.${i}.protocol`, `model "${p.model}" speaks ${model.protocol}, not ${p.protocol}`);
      if (p.protocol === 'mdc' && p.mdc_id === undefined) add(file, `panels.${i}.mdc_id`, 'MDC panels need mdc_id');
      if (p.input && model && !model.inputs.includes(p.input)) add(file, `panels.${i}.input`, `model "${p.model}" has no input "${p.input}"`);
      if (p.position) {
        const w = walls.get(p.position.wall);
        if (!w) add(file, `panels.${i}.position.wall`, `unknown wall "${p.position.wall}"`);
        else {
          if (w.room !== r.id) add(file, `panels.${i}.position.wall`, `wall "${w.id}" is in room "${w.room}"`);
          if (p.position.c > w.grid.cols || p.position.r > w.grid.rows) add(file, `panels.${i}.position`, 'outside the wall grid');
        }
        const k = `${p.position.wall}:${p.position.c}:${p.position.r}`;
        if (seenPos.has(k)) add(file, `panels.${i}.position`, 'two panels at one position');
        seenPos.add(k);
      }
    });
    if (r.schedule.weekly.length) {
      try {
        new Intl.DateTimeFormat('en-GB', { timeZone: r.schedule.timezone });
      } catch {
        add(file, 'schedule.timezone', `unknown time zone "${r.schedule.timezone}"`);
      }
    }
  }
  const usedOutputs = new Map<string, string>();
  for (const w of s.walls) {
    const file = `walls/${w.id}`;
    unique(w.id, file);
    const room = rooms.get(w.room);
    if (!room) add(file, 'room', `unknown room "${w.room}"`);
    else if (!room.walls.includes(w.id)) add(file, 'room', `room "${w.room}" does not list this wall`);
    if (!policies.has(w.policy)) add(file, 'policy', `unknown policy "${w.policy}"`);
    for (const [pos, out] of Object.entries(w.positions)) {
      const [c, r] = pos.split(':').map(Number) as [number, number];
      if (c < 1 || r < 1 || c > w.grid.cols || r > w.grid.rows) add(file, `positions.${pos}`, 'outside the wall grid');
      const [nodeId, connector] = out.split('/') as [string, string];
      const node = nodes.get(nodeId);
      if (!node) add(file, `positions.${pos}`, `unknown node "${nodeId}"`);
      else {
        if (!node.outputs.some((o) => o.connector === connector)) add(file, `positions.${pos}`, `node "${nodeId}" has no connector "${connector}"`);
        if (room && node.site !== room.site) add(file, `positions.${pos}`, `node "${nodeId}" is in another site`);
      }
      const prev = usedOutputs.get(out);
      if (prev) add(file, `positions.${pos}`, `output "${out}" already drives ${prev}`);
      usedOutputs.set(out, `${w.id} ${pos}`);
    }
  }
  for (const n of s.nodes) {
    const file = `nodes/${n.id}`;
    unique(n.id, file);
    if (!sites.has(n.site)) add(file, 'site', `unknown site "${n.site}"`);
    if (!s.images.rings[n.image_ring]) add(file, 'image_ring', `unknown ring "${n.image_ring}"`);
    if (n.management === 'legacy' && !n.legacy) add(file, 'legacy', 'legacy nodes need the legacy block (port, secret_ref, displays)');
    fp(n.fingerprint, file);
    const conns = n.outputs.map((o) => o.connector);
    if (new Set(conns).size !== conns.length) add(file, 'outputs', 'duplicate connector');
    const model = s.models.nodes[n.model];
    if (!model) add(file, 'model', `unknown node model "${n.model}"`);
    else if (n.outputs.length > model.outputs) add(file, 'outputs', `model "${n.model}" has ${model.outputs} outputs`);
  }
  return issues;
}
