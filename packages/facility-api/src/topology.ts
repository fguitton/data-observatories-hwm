import { z } from 'zod';
import { Id } from './common';

export const PanelProtocol = z.enum(['mdc', 'pjlink', 'nec', 'lg', 'none']);

export const Site = z.object({
  id: Id, name: z.string(),
  bridges: z.array(Id), relays: z.array(Id), rooms: z.array(Id)
});

export const Room = z.object({
  id: Id, site: Id, name: z.string(),
  walls: z.array(Id), panels: z.array(Id)
});

export const WallPosition = z.object({
  c: z.int().min(1), r: z.int().min(1),
  output: Id.nullable(),      // null when no node drives this position
  node: Id.nullable(),
  connector: z.string().nullable(),
  panel: Id.nullable(),
  panel_model: z.string().nullable()
});

export const Wall = z.object({
  id: Id, room: Id, name: z.string(),
  cols: z.int().min(1), rows: z.int().min(1),
  screen_px: z.object({ w: z.int(), h: z.int() }),
  screen_mm: z.object({ w: z.number(), h: z.number() }).nullable(),
  positions: z.array(WallPosition),
  topology_generation: z.int()
});

export const Node = z.object({
  id: Id, site: Id, serial: z.string(), mac: z.string(), ip: z.string().nullable(),
  model: z.string(), outputs: z.array(Id),
  /** Transition only: true while the node still runs ove-client (10-transition.md). Always false after the
   * legacy adapter is removed; deleted in API v2. Clients use it for a label, nothing else. */
  legacy: z.boolean()
});

export const Panel = z.object({
  id: Id, room: Id, model: z.string(), serial: z.string().nullable(),
  protocol: PanelProtocol, inputs: z.array(z.string()),
  temp_warn_c: z.number().nullable(), temp_max_c: z.number().nullable()
});
