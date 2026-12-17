// The configuration in MongoDB: sites, rooms, walls, nodes, policies, image rings and models, kept as one document
// (`configuration`, id `current`) whose version rises with every change. A change is validated whole before it is
// stored (desired/validate.ts); a configuration that fails is refused and the one in use stays. Every version is kept
// in `configuration_history`, so any earlier one can be restored. Changes need an administrator of every site, and
// are audited.
import type { Configuration as ConfigurationT } from '@ove/facility-api';
import { CONFIG_LISTS, CONFIG_OBJECTS, type ConfigBundle, type ConfigList, type DesiredState } from '@ove/spec-schema';
import { actorOf, audit, can, type Principal } from './access';
import type { Ctx } from './context';
import { type ConfigIssue, validateBundle } from './desired/validate';
import { emitEvent } from './events';
import type { Hwm } from './hwm';
import { OpError } from './operations';
import { iso } from './util';

type By = { person: string | null; via: string };
type Action = 'seed' | 'import' | 'put' | 'delete' | 'restore';
type CurrentDoc = { _id: 'current'; version: number; updated_at: string; updated_by: By; bundle: ConfigBundle };
type HistoryDoc = { _id: string; version: number; at: string; by: By; action: Action; object: string | null; bundle: ConfigBundle };

/** Versions kept for restoring; older ones are dropped. */
export const HISTORY_KEPT = 500;

export const EMPTY_BUNDLE: ConfigBundle = { sites: [], rooms: [], walls: [], nodes: [], policies: [], images: { rings: {}, rollback_after_s: 600 }, models: { panels: {}, nodes: {} } };

const current = (ctx: Ctx) => ctx.store.collection<CurrentDoc>('configuration');
const history = (ctx: Ctx) => ctx.store.collection<HistoryDoc>('configuration_history');
const histId = (v: number) => String(v).padStart(10, '0');
export const revisionOf = (version: number) => `v${version}`;

const SINGLES = ['images', 'models'] as const;
type Single = (typeof SINGLES)[number];
export type ConfigKind = ConfigList | Single;
export const isConfigKind = (k: string): k is ConfigKind => (CONFIG_LISTS as readonly string[]).includes(k) || (SINGLES as readonly string[]).includes(k);

/** A refused configuration, with its problems as the error's details. */
function refused(issues: ConfigIssue[]) {
  const first = issues[0]!;
  return new OpError('invalid', `the configuration has ${issues.length} problem${issues.length === 1 ? '' : 's'}; first: ${first.object}${first.path ? ` ${first.path}` : ''}: ${first.message}`, issues);
}

export class Configuration {
  /** One change at a time: each reads the current version and stores the next. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private hwm: Hwm) {}

  private get ctx() {
    return this.hwm.ctx;
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.queue.then(f, f);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Loads the stored configuration into the controller (empty when there is none) and builds the topology. */
  async load(): Promise<{ version: number }> {
    const doc = await current(this.ctx).get('current');
    const bundle = doc?.bundle ?? EMPTY_BUNDLE;
    const r = validateBundle(bundle, revisionOf(doc?.version ?? 0));
    if (!r.ok) {
      // stored configurations were valid when stored; a newer controller may check more
      await emitEvent(this.ctx, { source: 'spec', level: 'critical', message: `the stored configuration v${doc?.version} no longer validates: ${r.issues.length} problem(s); first: ${r.issues[0]!.object} ${r.issues[0]!.path}: ${r.issues[0]!.message}` });
      this.ctx.desired = { revision: revisionOf(doc?.version ?? 0), ...bundle };
    } else this.ctx.desired = r.state;
    await this.hwm.rebuildTopology();
    return { version: doc?.version ?? 0 };
  }

  /** Stores `raw` as the first configuration when there is none yet (a seed at installation, the simulator). */
  async seed(raw: unknown, via = 'seed'): Promise<{ seeded: boolean; version: number }> {
    return this.serial(async () => {
      const doc = await current(this.ctx).get('current');
      if (doc) return { seeded: false, version: doc.version };
      const r = validateBundle(raw, revisionOf(1));
      if (!r.ok) throw refused(r.issues);
      await this.store(r.bundle, r.state, 0, { person: null, via }, 'seed', null, null);
      return { seeded: true, version: 1 };
    });
  }

  async get(pr: Principal): Promise<ConfigurationT> {
    await this.need(pr, 'configuration.read', false);
    const doc = await current(this.ctx).get('current');
    return { version: doc?.version ?? 0, updated_at: doc?.updated_at ?? null, updated_by: doc?.updated_by ?? null, configuration: (doc?.bundle ?? EMPTY_BUNDLE) as ConfigurationT['configuration'] };
  }

  /** Replaces the whole configuration. */
  async import(pr: Principal, raw: unknown, version: number): Promise<ConfigurationT> {
    await this.need(pr, 'configuration.import');
    return this.change(pr, version, 'import', null, () => raw);
  }

  /** Adds or replaces one object; for `images` and `models`, replaces that object. */
  async put(pr: Principal, kind: string, id: string | null, object: unknown, version: number): Promise<ConfigurationT> {
    const name = this.name(kind, id);
    await this.need(pr, 'configuration.put', true, name);
    return this.change(pr, version, 'put', name, (b) => {
      if (!id) return { ...b, [kind]: object };
      const o = object as { id?: unknown } | null;
      if (!o || typeof o !== 'object' || o.id !== id) throw new OpError('invalid', `the object's id must be "${id}"`);
      const list = b[kind as ConfigList] as { id: string }[];
      const at = list.findIndex((x) => x.id === id);
      return { ...b, [kind]: at < 0 ? [...list, object] : list.map((x, i) => (i === at ? object : x)) };
    });
  }

  async delete(pr: Principal, kind: string, id: string, version: number): Promise<ConfigurationT> {
    const name = this.name(kind, id);
    if (!(CONFIG_LISTS as readonly string[]).includes(kind)) throw new OpError('invalid', `${kind} cannot be deleted, only replaced`);
    await this.need(pr, 'configuration.delete', true, name);
    return this.change(pr, version, 'delete', name, (b) => {
      const list = b[kind as ConfigList] as { id: string }[];
      if (!list.some((x) => x.id === id)) throw new OpError('not_found', `no ${name} in the configuration`);
      return { ...b, [kind]: list.filter((x) => x.id !== id) };
    });
  }

  /** Makes an earlier version current again, as a new version. */
  async restore(pr: Principal, from: number, version: number): Promise<ConfigurationT> {
    await this.need(pr, 'configuration.restore', true, `v${from}`);
    const h = await history(this.ctx).get(histId(from));
    if (!h) throw new OpError('not_found', `version ${from} is not kept`);
    return this.change(pr, version, 'restore', `v${from}`, () => h.bundle);
  }

  async history(pr: Principal, limit = 100) {
    await this.need(pr, 'configuration.read', false);
    const all = await history(this.ctx).find({}, { sort: { version: -1 }, limit });
    return all.map((h) => ({ version: h.version, at: h.at, by: h.by, action: h.action, object: h.object }));
  }

  private name(kind: string, id: string | null) {
    if (!isConfigKind(kind)) throw new OpError('not_found', `unknown kind ${kind}; one of ${[...CONFIG_LISTS, ...SINGLES].join(', ')}`);
    const single = (SINGLES as readonly string[]).includes(kind);
    if (single && id) throw new OpError('not_found', `${kind} is one object: PUT /configuration/${kind}`);
    if (!single && !id) throw new OpError('not_found', `name the object: /configuration/${kind}/{id}`);
    if (!single) {
      const r = CONFIG_OBJECTS[kind as ConfigList].shape.id.safeParse(id);
      if (!r.success) throw new OpError('invalid', `"${id}" is not a valid id`);
    }
    return single ? kind : `${kind}/${id}`;
  }

  /** Configuration covers every site: reading and changing it need an administrator of everything. */
  private async need(pr: Principal, action: string, write = true, target = 'configuration') {
    if (await can(this.ctx, pr, null, { cap: 'admin' }, write)) return;
    if (write) await audit(this.ctx, pr, action, [target], 'denied');
    throw new OpError('forbidden', 'the configuration needs the Administrator role over all sites');
  }

  private change(pr: Principal, version: number, action: Action, object: string | null, next: (b: ConfigBundle) => unknown): Promise<ConfigurationT> {
    return this.serial(async () => {
      const doc = await current(this.ctx).get('current');
      const at = doc?.version ?? 0;
      if (version !== at) throw new OpError('conflict', `the configuration is at version ${at}, not ${version}: someone changed it; read it again`);
      const raw = next(doc?.bundle ?? EMPTY_BUNDLE);
      const r = validateBundle(raw, revisionOf(at + 1));
      if (!r.ok) {
        await audit(this.ctx, pr, `configuration.${action}`, [object ?? 'configuration'], 'failed', { reason: `${r.issues.length} problem(s)` });
        throw refused(r.issues);
      }
      await this.store(r.bundle, r.state, at, actorOf(pr).requestedBy, action, object, pr);
      return this.get(pr);
    });
  }

  private async store(bundle: ConfigBundle, state: DesiredState, at: number, by: By, action: Action, object: string | null, pr: Principal | null) {
    const ctx = this.ctx;
    const version = at + 1;
    const now = iso(ctx.clock());
    await history(ctx).put({ _id: histId(version), version, at: now, by, action, object, bundle });
    await current(ctx).put({ _id: 'current', version, updated_at: now, updated_by: by, bundle });
    if (version > HISTORY_KEPT) await history(ctx).deleteMany({ version: { $lte: version - HISTORY_KEPT } });
    await audit(ctx, pr, `configuration.${action}`, [object ?? 'configuration'], 'succeeded', { reason: `version ${version}` });
    ctx.desired = state;
    await this.hwm.rebuildTopology();
  }
}
