// Reads and validates the authored layer, from a directory or from a signed Git commit (04-desired-state.md).
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { ImagesFile, ModelsFile, NodeFile, PolicyFile, RoomFile, SiteFile, WallFile, type DesiredState } from '@ove/spec-schema';

export type LoadIssue = { file: string; path: string; message: string };
export type LoadResult = { ok: true; state: DesiredState } | { ok: false; issues: LoadIssue[] };

/** A source of files: relative path → text. */
export type FileSource = { revision: string; list(dir: string): Promise<string[]>; read(path: string): Promise<string | null> };

export function directorySource(root: string, revision = 'working-tree'): FileSource {
  return {
    revision,
    async list(dir) {
      try {
        return (await readdir(join(root, dir))).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).sort();
      } catch {
        return [];
      }
    },
    async read(path) {
      try {
        return await readFile(join(root, path), 'utf8');
      } catch {
        return null;
      }
    }
  };
}

async function git(repo: string, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** Reads `ref` of a Git repository. With `requireSigned`, the commit's signature must verify (`git verify-commit`). */
export async function gitSource(repo: string, ref: string, requireSigned: boolean): Promise<FileSource> {
  const rev = await git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (rev.code !== 0) throw new Error(`cannot resolve ${ref}: ${rev.err.trim()}`);
  const sha = rev.out.trim();
  if (requireSigned) {
    const v = await git(repo, ['verify-commit', sha]);
    if (v.code !== 0) throw new Error(`commit ${sha} is not signed by a trusted key: ${v.err.trim()}`);
  }
  return {
    revision: sha,
    async list(dir) {
      const r = await git(repo, ['ls-tree', '--name-only', `${sha}:${dir}`]);
      if (r.code !== 0) return [];
      return r.out.split('\n').filter((f) => f.endsWith('.yaml') || f.endsWith('.yml')).sort();
    },
    async read(path) {
      const r = await git(repo, ['show', `${sha}:${path}`]);
      return r.code === 0 ? r.out : null;
    }
  };
}

async function parseFile<T extends z.ZodType>(src: FileSource, path: string, schema: T, issues: LoadIssue[]): Promise<z.infer<T> | null> {
  const text = await src.read(path);
  if (text === null) {
    issues.push({ file: path, path: '', message: 'missing file' });
    return null;
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (e) {
    issues.push({ file: path, path: '', message: `YAML: ${(e as Error).message}` });
    return null;
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    for (const i of r.error.issues) issues.push({ file: path, path: i.path.join('.'), message: i.message });
    return null;
  }
  return r.data;
}

export async function loadDesiredState(src: FileSource): Promise<LoadResult> {
  const issues: LoadIssue[] = [];
  const many = async <T extends z.ZodType>(dir: string, schema: T) => {
    const out: z.infer<T>[] = [];
    for (const f of await src.list(dir)) {
      const v = await parseFile(src, `${dir}/${f}`, schema, issues);
      if (v) {
        const id = (v as unknown as { id: string }).id;
        const base = f.replace(/\.ya?ml$/, '');
        if (id !== base) issues.push({ file: `${dir}/${f}`, path: 'id', message: `id "${id}" must match the file name "${base}"` });
        out.push(v);
      }
    }
    return out;
  };
  const state: DesiredState = {
    revision: src.revision,
    sites: await many('sites', SiteFile),
    rooms: await many('rooms', RoomFile),
    walls: await many('walls', WallFile),
    nodes: await many('nodes', NodeFile),
    policies: await many('policies', PolicyFile),
    images: (await parseFile(src, 'images.yaml', ImagesFile, issues)) ?? { rings: {}, rollback_after_s: 600 },
    models: (await parseFile(src, 'models.yaml', ModelsFile, issues)) ?? { panels: {}, nodes: {} }
  };
  if (issues.length === 0) issues.push(...crossCheck(state));
  return issues.length ? { ok: false, issues } : { ok: true, state };
}

/** References between files. A commit that fails any check is rejected whole. */
export function crossCheck(s: DesiredState): LoadIssue[] {
  const issues: LoadIssue[] = [];
  const add = (file: string, path: string, message: string) => issues.push({ file, path, message });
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
    unique(x.id, `sites/${x.id}.yaml`);
    for (const b of x.bridges) unique(b.id, `sites/${x.id}.yaml`);
  }
  const fingerprints = new Map<string, string>();
  const fp = (f: string | undefined, file: string) => {
    if (!f) return;
    const prev = fingerprints.get(f);
    if (prev) add(file, 'fingerprint', `fingerprint also enrolled in ${prev}`);
    else fingerprints.set(f, file);
  };
  for (const x of s.sites) for (const b of x.bridges) fp(b.fingerprint, `sites/${x.id}.yaml`);

  for (const r of s.rooms) {
    const file = `rooms/${r.id}.yaml`;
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
    const file = `walls/${w.id}.yaml`;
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
    const file = `nodes/${n.id}.yaml`;
    unique(n.id, file);
    if (!sites.has(n.site)) add(file, 'site', `unknown site "${n.site}"`);
    if (!s.images.rings[n.image_ring]) add(file, 'image_ring', `unknown ring "${n.image_ring}"`);
    if (n.management === 'supervisor' && !n.fingerprint) add(file, 'fingerprint', 'supervisor nodes need the fingerprint from their Not enrolled screen');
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
