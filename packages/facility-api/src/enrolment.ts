import { z } from 'zod';
import { Id, Time } from './common';

/**
 * What a machine says about itself when it first connects: enough for an administrator to tell which machine it
 * is, and to recognise one already known (same serial or network card) that came back with a new key.
 * Monitor serials come from EDID and are often missing or repeated: hints only.
 */
export const MachineFacts = z.object({
  hostname: z.string().max(253),
  serial: z.string().max(128).nullable(),
  macs: z.array(z.string().max(32)).max(16),
  /** Maker and model of the machine, as its firmware gives them. */
  model: z.string().max(256).nullable(),
  os: z.string().max(256).nullable(),
  monitors: z
    .array(
      z.object({
        /** The name the supervisor gives the screen: `TOP`/`BOTTOM` by arrangement, or a connector such as `DP-1`. */
        connector: z.string().regex(/^[A-Za-z0-9-]+$/).max(32),
        mode: z.string().regex(/^\d+x\d+@\d+$/).nullable(),
        /** Where the operating system arranges it, in desktop pixels. */
        bounds: z.object({ x: z.int(), y: z.int(), w: z.int(), h: z.int() }).nullable(),
        edid: z.object({ make: z.string().max(64).nullable(), model: z.string().max(64).nullable(), serial: z.string().max(64).nullable() }).nullable()
      })
    )
    .max(16)
});
export type MachineFacts = z.infer<typeof MachineFacts>;

/** A known machine this one may be: same name, serial or network card. */
export const EnrolmentMatch = z.object({ node: Id, by: z.array(z.enum(['id', 'serial', 'mac'])) });

/** A machine that connected with a key no node is enrolled with, waiting for an administrator. */
export const Enrolment = z.object({
  /** SHA-256 of the machine's key: what is enrolled. */
  fingerprint: z.string(),
  /** Short form of the fingerprint, shown large on the machine's screens to match it with this record. */
  code: z.string(),
  /** The node id the machine asks for (its host name). */
  node: Id,
  status: z.enum(['pending', 'refused']),
  /** The site of the bridge it came through; null when it connected directly. */
  site: Id.nullable(),
  via_bridge: Id.nullable(),
  remote: z.string(),
  facts: MachineFacts.nullable(),
  first_seen: Time,
  last_seen: Time,
  /** Connected now and waiting: approving it starts it at once. */
  connected: z.boolean(),
  matches: z.array(EnrolmentMatch)
});
export type Enrolment = z.infer<typeof Enrolment>;

export const EnrolmentApprove = z.object({
  /** Required when the machine connected directly; otherwise the bridge's site. */
  site: Id.optional(),
  /** A node model from the configuration; default: the first with enough outputs. */
  model: z.string().optional(),
  /** Default: the first image ring. */
  image_ring: z.string().optional(),
  /** Must be true to give an existing node this new key (a re-imaged or replaced machine). */
  replace: z.boolean().default(false)
});

/** A node enrolled through the console, kept in MongoDB. */
export const EnrolledMachine = z.object({
  node: Id,
  site: Id,
  fingerprint: z.string(),
  code: z.string(),
  serial: z.string(),
  mac: z.string(),
  model: z.string(),
  image_ring: z.string(),
  outputs: z.array(z.object({ connector: z.string(), mode: z.string() })),
  facts: MachineFacts.nullable(),
  enrolled_at: Time,
  enrolled_by: z.object({ person: Id.nullable(), via: z.string() })
});
export type EnrolledMachine = z.infer<typeof EnrolledMachine>;
