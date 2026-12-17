// An index over one desired-state revision: contract topology objects and the footprint of any target.
import type { Node, Panel, Room, Site, Wall } from '@ove/facility-api';
import type { DesiredState, NodeFile, RoomFile, RoomPanel, WallFile } from '@ove/spec-schema';
import type { z } from 'zod';

export type OutputInfo = { output: string; node: string; connector: string; mode: string; rotation: number; wall: string | null; c: number | null; r: number | null; room: string | null; site: string };
export type PanelInfo = { panel: RoomPanel; room: string; site: string; wall: string | null; c: number | null; r: number | null };
export type TargetKind = 'site' | 'room' | 'wall' | 'node' | 'output' | 'panel' | 'bridge';
export type Footprint = { kind: TargetKind; id: string; sites: string[]; rooms: string[]; walls: string[]; nodes: string[]; outputs: string[]; panels: string[] };

const DEFAULT_PORTS: Record<string, number> = { mdc: 1515, pjlink: 4352, nec: 7142, lg: 9761, none: 0 };
export const defaultPanelPort = (p: RoomPanel) => p.port ?? DEFAULT_PORTS[p.protocol] ?? 0;

export class Topology {
  readonly sites = new Map<string, DesiredState['sites'][number]>();
  readonly rooms = new Map<string, RoomFile>();
  readonly walls = new Map<string, WallFile>();
  readonly nodes = new Map<string, NodeFile>();
  readonly outputs = new Map<string, OutputInfo>();
  readonly panels = new Map<string, PanelInfo>();
  readonly bridges = new Map<string, { id: string; site: string; fingerprint: string }>();

  constructor(readonly state: DesiredState, readonly generation: number) {
    for (const s of state.sites) {
      this.sites.set(s.id, s);
      for (const b of s.bridges) this.bridges.set(b.id, { id: b.id, site: s.id, fingerprint: b.fingerprint });
    }
    for (const r of state.rooms) this.rooms.set(r.id, r);
    for (const w of state.walls) this.walls.set(w.id, w);
    for (const n of state.nodes) {
      this.nodes.set(n.id, n);
      for (const o of n.outputs) {
        const id = `${n.id}/${o.connector}`;
        this.outputs.set(id, { output: id, node: n.id, connector: o.connector, mode: o.mode, rotation: o.rotation, wall: null, c: null, r: null, room: null, site: n.site });
      }
    }
    for (const w of state.walls) {
      for (const [pos, out] of Object.entries(w.positions)) {
        const info = this.outputs.get(out);
        if (!info) continue;
        const [c, r] = pos.split(':').map(Number) as [number, number];
        Object.assign(info, { wall: w.id, c, r, room: w.room });
      }
    }
    for (const r of state.rooms) {
      for (const p of r.panels) {
        this.panels.set(p.id, { panel: p, room: r.id, site: r.site, wall: p.position?.wall ?? null, c: p.position?.c ?? null, r: p.position?.r ?? null });
      }
    }
  }

  kindOf(id: string): TargetKind | null {
    if (this.outputs.has(id)) return 'output';
    if (this.nodes.has(id)) return 'node';
    if (this.panels.has(id)) return 'panel';
    if (this.walls.has(id)) return 'wall';
    if (this.rooms.has(id)) return 'room';
    if (this.sites.has(id)) return 'site';
    if (this.bridges.has(id)) return 'bridge';
    return null;
  }

  outputsOfNode(node: string): OutputInfo[] {
    return [...this.outputs.values()].filter((o) => o.node === node);
  }
  outputsOfWall(wall: string): OutputInfo[] {
    return [...this.outputs.values()].filter((o) => o.wall === wall).sort((a, b) => a.r! - b.r! || a.c! - b.c!);
  }
  panelsOfRoom(room: string): PanelInfo[] {
    return [...this.panels.values()].filter((p) => p.room === room);
  }
  nodesOfRoom(room: string): string[] {
    return [...new Set([...this.outputs.values()].filter((o) => o.room === room).map((o) => o.node))].sort();
  }
  roomsOfSite(site: string): RoomFile[] {
    return [...this.rooms.values()].filter((r) => r.site === site);
  }
  nodesOfSite(site: string): NodeFile[] {
    return [...this.nodes.values()].filter((n) => n.site === site);
  }

  /** Everything a target covers, used for grants (a grant must cover the whole footprint) and for `affects`. */
  footprint(id: string): Footprint | null {
    const kind = this.kindOf(id);
    if (!kind) return null;
    const outs: OutputInfo[] = [];
    const panels: PanelInfo[] = [];
    let sites: string[] = [];
    switch (kind) {
      case 'output':
        outs.push(this.outputs.get(id)!);
        break;
      case 'node':
        outs.push(...this.outputsOfNode(id));
        sites = [this.nodes.get(id)!.site];
        break;
      case 'panel':
        panels.push(this.panels.get(id)!);
        break;
      case 'wall': {
        outs.push(...this.outputsOfWall(id));
        panels.push(...[...this.panels.values()].filter((p) => p.wall === id));
        const room = this.rooms.get(this.walls.get(id)!.room);
        if (room) sites = [room.site];
        break;
      }
      case 'room': {
        outs.push(...[...this.outputs.values()].filter((o) => o.room === id));
        panels.push(...this.panelsOfRoom(id));
        sites = [this.rooms.get(id)!.site];
        break;
      }
      case 'site':
      case 'bridge': {
        const site = kind === 'site' ? id : this.bridges.get(id)!.site;
        outs.push(...[...this.outputs.values()].filter((o) => o.site === site));
        panels.push(...[...this.panels.values()].filter((p) => p.site === site));
        sites = [site];
        break;
      }
    }
    const uniq = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort();
    const fp: Footprint = {
      kind,
      id,
      sites: uniq([...sites, ...outs.map((o) => o.site), ...panels.map((p) => p.site)]),
      rooms: uniq([...(kind === 'room' ? [id] : []), ...(kind === 'wall' ? [this.walls.get(id)!.room] : []), ...outs.map((o) => o.room), ...panels.map((p) => p.room)]),
      walls: uniq([...(kind === 'wall' ? [id] : []), ...outs.map((o) => o.wall), ...panels.map((p) => p.wall)]),
      nodes: uniq(kind === 'node' ? [id] : outs.map((o) => o.node)),
      outputs: uniq(outs.map((o) => o.output)),
      panels: uniq(panels.map((p) => p.panel.id))
    };
    return fp;
  }

  // ── contract objects ──
  site(id: string): z.infer<typeof Site> | null {
    const s = this.sites.get(id);
    if (!s) return null;
    return { id: s.id, name: s.name, bridges: s.bridges.map((b) => b.id), relays: s.relays.map((r) => r.id), rooms: this.roomsOfSite(id).map((r) => r.id).sort() };
  }
  room(id: string): z.infer<typeof Room> | null {
    const r = this.rooms.get(id);
    if (!r) return null;
    return { id: r.id, site: r.site, name: r.name, walls: [...r.walls], panels: r.panels.filter((p) => !p.position).map((p) => p.id) };
  }
  wall(id: string): z.infer<typeof Wall> | null {
    const w = this.walls.get(id);
    if (!w) return null;
    const positions = [];
    for (let r = 1; r <= w.grid.rows; r++) {
      for (let c = 1; c <= w.grid.cols; c++) {
        const out = w.positions[`${c}:${r}`] ?? null;
        const o = out ? this.outputs.get(out) : undefined;
        const panel = [...this.panels.values()].find((p) => p.wall === id && p.c === c && p.r === r);
        positions.push({ c, r, output: out, node: o?.node ?? null, connector: o?.connector ?? null, panel: panel?.panel.id ?? null, panel_model: panel?.panel.model ?? null });
      }
    }
    return { id: w.id, room: w.room, name: w.name, cols: w.grid.cols, rows: w.grid.rows, screen_px: w.screen_px, screen_mm: w.screen_mm ?? null, positions, topology_generation: this.generation };
  }
  node(id: string): z.infer<typeof Node> | null {
    const n = this.nodes.get(id);
    if (!n) return null;
    return { id: n.id, site: n.site, serial: n.serial, mac: n.mac, ip: n.ip ?? null, model: n.model, outputs: n.outputs.map((o) => `${n.id}/${o.connector}`), legacy: n.management === 'legacy' };
  }
  panel(id: string): z.infer<typeof Panel> | null {
    const p = this.panels.get(id);
    if (!p) return null;
    const model = this.state.models.panels[p.panel.model];
    return { id: p.panel.id, room: p.room, model: p.panel.model, serial: p.panel.serial ?? null, protocol: p.panel.protocol, inputs: model?.inputs ?? [], temp_warn_c: model?.temp_warn_c ?? null, temp_max_c: model?.temp_max_c ?? null };
  }
}
