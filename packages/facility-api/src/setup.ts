import { z } from 'zod';
import { Id, Time } from './common';

const Pos = z.string().regex(/^\d+:\d+$/, 'a position is "c:r"');
const By = z.object({ person: Id.nullable(), via: z.string() });

/**
 * Wall setup: placing each machine's screens on a wall. While a wall is in setup, every taking part machine's
 * screens show a pattern: a code and colour per machine, and their piece of one picture spread over the whole wall
 * at the admin's current guess (`draft`). The admin moves machines in the console until the picture on the wall is
 * whole, then saves. Nothing on those screens shows content until the setup is saved or cancelled.
 */
export const WallSetupMachine = z.object({
  node: Id,
  /** Shown large on the machine's screens, e.g. `K2`. */
  code: z.string(),
  /** Background hue of its screens, 0–359. */
  hue: z.int(),
  /** Its screens, top to bottom as the machine arranges them. */
  outputs: z.array(z.object({ output: Id, connector: z.string() }))
});

export const WallSetup = z.object({
  wall: Id,
  cols: z.int(),
  rows: z.int(),
  /** `"c:r"` → output: the current guess. Outputs missing from it are not placed. */
  draft: z.record(Pos, Id),
  machines: z.array(WallSetupMachine),
  /** Rises with every change; send it back with a change, which is refused if someone changed the draft since. */
  version: z.int(),
  started_at: Time,
  started_by: By
});
export type WallSetup = z.infer<typeof WallSetup>;

export const WallSetupStart = z.object({
  /** Start from the wall's saved positions (default) or from nothing placed. */
  from: z.enum(['current', 'empty']).default('current')
});

export const WallSetupDraft = z.object({ draft: z.record(Pos, Id), version: z.int() });

export const WallSetupFlash = z.object({ node: Id });

/** Where each screen of a wall is. Saved by wall setup; until then, the wall's default positions. */
export const WallMapping = z.object({
  wall: Id,
  source: z.enum(['setup', 'default']),
  positions: z.record(Pos, Id),
  updated_at: Time.nullable(),
  updated_by: By.nullable()
});
export type WallMapping = z.infer<typeof WallMapping>;
