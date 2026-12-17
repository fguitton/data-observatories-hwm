// Wall setup: which machine's screens are where on a wall. Each machine knows its own screens (top and bottom, from
// the operating system's arrangement), but not which column of the wall it drives: that depends on cabling, which
// only someone looking at the wall can see. During setup the screens show a pattern (setup-pattern.ts), the admin
// places machines in the console until the picture on the wall is whole, and the result is saved in MongoDB.
import type { WallMapping, WallSetup } from '@ove/facility-api';
import type { DesiredState } from '@ove/spec-schema';
import { actorOf, audit, can, type Principal } from './access';
import type { Ctx } from './context';
import { withMachines } from './enrolment';
import { emitEvent } from './events';
import type { Hwm } from './hwm';
import { OpError } from './operations';
import { machineCode, machineHue, type SetupDoc } from './setup-pattern';
import { iso } from './util';

/** A wall's saved screen positions (`wall_mappings`, keyed by wall). */
export type MappingDoc = { _id: string; positions: Record<string, string>; updated_at: string; updated_by: { person: string | null; via: string } };

const mappings = (ctx: Ctx) => ctx.store.collection<MappingDoc>('wall_mappings');
const setups = (ctx: Ctx) => ctx.store.collection<SetupDoc>('wall_setups');

/**
 * The configuration with each wall's saved positions in place of its default ones. Positions of machines that are
 * gone, or outside the wall's grid, are dropped; a screen placed on a wall by setup leaves any default position it
 * had on another wall.
 */
export async function effectiveState(ctx: Ctx, configured: DesiredState): Promise<DesiredState> {
  const desired = await withMachines(ctx, configured);
  const saved = await mappings(ctx).find({});
  if (!saved.length) return desired;
  const outputs = new Set(desired.nodes.flatMap((n) => n.outputs.map((o) => `${n.id}/${o.connector}`)));
  const byWall = new Map(saved.filter((m) => desired.walls.some((w) => w.id === m._id)).map((m) => [m._id, m]));
  const claimed = new Set([...byWall.values()].flatMap((m) => Object.values(m.positions)));
  const walls = desired.walls.map((w) => {
    const m = byWall.get(w.id);
    const positions = Object.fromEntries(
      Object.entries(m ? m.positions : w.positions).filter(([pos, out]) => {
        if (!outputs.has(out) || (!m && claimed.has(out))) return false;
        const [c, r] = pos.split(':').map(Number) as [number, number];
        return c >= 1 && r >= 1 && c <= w.grid.cols && r <= w.grid.rows;
      })
    );
    return { ...w, positions };
  });
  return { ...desired, walls };
}

/** Screens of a machine in the order they are stacked: top first, bottom last, then by name. */
function connectorRank(c: string) {
  const u = c.toUpperCase();
  return u === 'TOP' || u === 'LEFT' || u === 'MAIN' ? 0 : u === 'BOTTOM' || u === 'RIGHT' ? 2 : 1;
}

export class WallSetups {
  constructor(private hwm: Hwm) {}

  private get ctx() {
    return this.hwm.ctx;
  }

  private wall(id: string) {
    const w = this.ctx.topo?.walls.get(id);
    if (!w) throw new OpError('not_found', `unknown wall ${id}`);
    return w;
  }

  private async needAdmin(pr: Principal, wall: string, action: string) {
    if (await can(this.ctx, pr, this.ctx.topo!.footprint(wall), { cap: 'admin' })) return;
    await audit(this.ctx, pr, action, [wall], 'denied');
    throw new OpError('forbidden', `setting up ${wall} needs the administrator role there`);
  }

  private async doc(wall: string) {
    const d = await setups(this.ctx).get(wall);
    if (!d) throw new OpError('not_found', `wall ${wall} is not in setup`);
    return d;
  }

  private checkVersion(d: SetupDoc, version: number) {
    if (d.version !== version) throw new OpError('conflict', `the setup of ${d.wall} changed since version ${version}; it is at ${d.version}`, { version: d.version });
  }

  /** Machines that can take part: at the wall's site, with screens on this wall or on no wall, and in no other setup. */
  private async candidates(wall: string): Promise<string[]> {
    const t = this.ctx.topo!;
    const site = t.rooms.get(this.wall(wall).room)!.site;
    const busy = new Set((await setups(this.ctx).find({})).filter((s) => s.wall !== wall).flatMap((s) => s.machines.map((m) => m.node)));
    return t
      .nodesOfSite(site)
      .map((n) => n.id)
      .filter((id) => {
        const outs = t.outputsOfNode(id);
        return outs.length > 0 && !busy.has(id) && outs.every((o) => o.wall === null || o.wall === wall);
      })
      .sort();
  }

  public(d: SetupDoc): WallSetup {
    const t = this.ctx.topo!;
    const w = this.wall(d.wall);
    return {
      wall: d.wall,
      cols: w.grid.cols,
      rows: w.grid.rows,
      draft: d.draft,
      machines: d.machines.map((m) => ({
        ...m,
        outputs: t
          .outputsOfNode(m.node)
          .sort((a, b) => connectorRank(a.connector) - connectorRank(b.connector) || a.connector.localeCompare(b.connector, undefined, { numeric: true }))
          .map((o) => ({ output: o.output, connector: o.connector }))
      })),
      version: d.version,
      started_at: d.started_at,
      started_by: d.started_by
    };
  }

  async get(wall: string): Promise<WallSetup | null> {
    this.wall(wall);
    const d = await setups(this.ctx).get(wall);
    return d ? this.public(d) : null;
  }

  async mapping(wall: string): Promise<WallMapping> {
    const t = this.ctx.topo!;
    this.wall(wall);
    const m = await mappings(this.ctx).get(wall);
    // the topology already holds the effective positions, saved or default
    const positions = Object.fromEntries(t.outputsOfWall(wall).map((o) => [`${o.c}:${o.r}`, o.output]));
    return { wall, source: m ? 'setup' : 'default', positions, updated_at: m?.updated_at ?? null, updated_by: m?.updated_by ?? null };
  }

  /** Puts the wall in setup: its machines' screens switch from content to the pattern. */
  async start(pr: Principal, wall: string, from: 'current' | 'empty'): Promise<WallSetup> {
    const ctx = this.ctx;
    this.wall(wall);
    await this.needAdmin(pr, wall, 'wall.setup.start');
    if (await setups(ctx).get(wall)) throw new OpError('conflict', `wall ${wall} is already in setup`);
    const nodes = await this.candidates(wall);
    if (!nodes.length) throw new OpError('invalid', `no machine at ${wall}'s site can take part: each is on another wall or in another setup`);
    const draft = from === 'empty' ? {} : Object.fromEntries(ctx.topo!.outputsOfWall(wall).filter((o) => nodes.includes(o.node)).map((o) => [`${o.c}:${o.r}`, o.output]));
    const d: SetupDoc = {
      _id: wall,
      wall,
      draft,
      machines: nodes.map((node, i) => ({ node, code: machineCode(i), hue: machineHue(i) })),
      flash: null,
      version: 1,
      started_at: iso(ctx.clock()),
      started_by: actorOf(pr).requestedBy
    };
    if (!(await setups(ctx).insert(d))) throw new OpError('conflict', `wall ${wall} is already in setup`);
    await audit(ctx, pr, 'wall.setup.start', [wall], 'succeeded');
    await emitEvent(ctx, { source: 'audit', level: 'info', wall, message: `wall ${wall} in setup: ${nodes.length} machines show the setup pattern instead of content` });
    await this.hwm.rederive();
    return this.public(d);
  }

  private validate(d: SetupDoc, draft: Record<string, string>) {
    const t = this.ctx.topo!;
    const w = this.wall(d.wall);
    const allowed = new Set(d.machines.flatMap((m) => t.outputsOfNode(m.node).map((o) => o.output)));
    const issues: { path: string[]; message: string }[] = [];
    const seen = new Set<string>();
    for (const [pos, out] of Object.entries(draft)) {
      const [c, r] = pos.split(':').map(Number) as [number, number];
      if (c < 1 || r < 1 || c > w.grid.cols || r > w.grid.rows) issues.push({ path: ['draft', pos], message: `outside the ${w.grid.cols}×${w.grid.rows} grid` });
      if (!allowed.has(out)) issues.push({ path: ['draft', pos], message: `${out} is not a screen of a machine in this setup` });
      if (seen.has(out)) issues.push({ path: ['draft', pos], message: `${out} is placed twice` });
      seen.add(out);
    }
    if (issues.length) throw new OpError('invalid', issues[0]!.message, issues);
  }

  /** A new guess: the pattern on the wall follows at once. */
  async update(pr: Principal, wall: string, draft: Record<string, string>, version: number): Promise<WallSetup> {
    await this.needAdmin(pr, wall, 'wall.setup.update');
    const d = await this.doc(wall);
    this.checkVersion(d, version);
    this.validate(d, draft);
    const next: SetupDoc = { ...d, draft, flash: null, version: d.version + 1 };
    await setups(this.ctx).put(next);
    await this.hwm.rederive();
    return this.public(next);
  }

  /** Makes one machine's screens blink for a few seconds, to find them on the wall. */
  async flash(pr: Principal, wall: string, node: string): Promise<void> {
    await this.needAdmin(pr, wall, 'wall.setup.update');
    const d = await this.doc(wall);
    if (!d.machines.some((m) => m.node === node)) throw new OpError('not_found', `${node} is not in the setup of ${wall}`);
    await setups(this.ctx).patch(wall, { flash: { node, n: (d.flash?.n ?? 0) + 1 } });
    await this.hwm.rederive();
  }

  /** Saves the guess as the wall's positions and puts content back on its screens. */
  async save(pr: Principal, wall: string, version: number): Promise<WallMapping> {
    const ctx = this.ctx;
    await this.needAdmin(pr, wall, 'wall.setup.save');
    const d = await this.doc(wall);
    this.checkVersion(d, version);
    this.validate(d, d.draft);
    await mappings(ctx).put({ _id: wall, positions: d.draft, updated_at: iso(ctx.clock()), updated_by: actorOf(pr).requestedBy });
    await setups(ctx).delete(wall);
    await audit(ctx, pr, 'wall.setup.save', [wall], 'succeeded');
    await emitEvent(ctx, { source: 'audit', level: 'info', wall, message: `wall ${wall} set up: ${Object.keys(d.draft).length} screens placed` });
    await this.hwm.rebuildTopology();
    return this.mapping(wall);
  }

  /** Leaves setup without saving: the screens go back to the positions they had. */
  async cancel(pr: Principal, wall: string): Promise<void> {
    await this.needAdmin(pr, wall, 'wall.setup.cancel');
    await this.doc(wall);
    await setups(this.ctx).delete(wall);
    await audit(this.ctx, pr, 'wall.setup.cancel', [wall], 'succeeded');
    await emitEvent(this.ctx, { source: 'audit', level: 'info', wall, message: `wall ${wall} setup cancelled; screens back to their saved positions` });
    await this.hwm.rederive();
  }
}
