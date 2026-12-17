import { z } from 'zod';
import { Time } from './common';

const By = z.object({ person: z.string().nullable(), via: z.string() });
const Obj = z.record(z.string(), z.unknown());

/**
 * The configuration: sites, rooms, walls, nodes, policies, image rings and models. Kept in MongoDB as one document
 * that rises in version with every change; each change is validated whole and audited. The objects follow the
 * schemas of 04-desired-state.md (checked by the controller).
 */
export const ConfigurationObjects = z.object({
  sites: z.array(Obj),
  rooms: z.array(Obj),
  walls: z.array(Obj),
  nodes: z.array(Obj),
  policies: z.array(Obj),
  images: Obj,
  models: Obj
});

export const Configuration = z.object({
  /** 0 when nothing was ever stored. Send it back with a change: refused if the configuration changed since. */
  version: z.int(),
  updated_at: Time.nullable(),
  updated_by: By.nullable(),
  configuration: ConfigurationObjects
});
export type Configuration = z.infer<typeof Configuration>;

/** Replace the whole configuration (import). */
export const ConfigurationImport = z.object({ configuration: z.unknown(), version: z.int() });
/** Add or replace one object (`PUT /configuration/{kind}/{id}`), or `images`/`models` (`PUT /configuration/{kind}`). */
export const ConfigurationPut = z.object({ object: z.unknown(), version: z.int() });

/** Why a configuration was refused: one entry per problem (the error's `details`). */
export const ConfigurationIssue = z.object({ object: z.string(), path: z.string(), message: z.string() });

export const ConfigurationChange = z.object({
  version: z.int(),
  at: Time,
  by: By,
  action: z.enum(['seed', 'import', 'put', 'delete', 'restore']),
  /** The object changed, e.g. `walls/main-wall`; null for a whole import. */
  object: z.string().nullable()
});
