// Derived layer: one signed spec per node and per bridge (04-desired-state.md).
import { z } from 'zod';
import { Id, Time } from '@ove/facility-api';

export const SPEC_SCHEMA = 1;

export const NodeSpecOutput = z.object({
  output: Id,
  connector: z.string(),
  mode: z.string(),
  rotation: z.int(),
  wall: Id.nullable(),
  c: z.int().nullable(),
  r: z.int().nullable(),
  url: z.string().nullable(),
  profile: z.string(),
  policy: Id.nullable(),
  enabled: z.boolean()
});

export const ChromiumPolicy = z.object({
  url_allowlist: z.array(z.string()),
  devtools: z.boolean(),
  downloads: z.boolean(),
  extensions: z.boolean(),
  password_manager: z.boolean(),
  first_run_prompts: z.boolean()
});

export const NodeSpec = z.object({
  schema: z.literal(SPEC_SCHEMA),
  node: Id,
  generation: z.int().min(1),
  issued_at: Time,
  image: z.object({ target_version: z.string(), update_window: z.string().nullable(), rollback_after_s: z.int() }),
  outputs: z.array(NodeSpecOutput),
  policies: z.record(z.string(), ChromiumPolicy),
  supervisor: z.object({ console_min_level: z.enum(['debug', 'info', 'warning', 'error']), rate_per_output: z.int(), capture_max: z.string() }),
  telemetry: z.object({ buffer_max_mb: z.int(), buffer_max_days: z.int(), redaction_profile: z.string(), query_allowlist: z.array(z.string()) }),
  signature: z.string().optional()
});

export const BridgePanel = z.object({
  panel: Id,
  room: Id,
  protocol: z.enum(['mdc', 'pjlink', 'nec', 'lg', 'none']),
  host: z.string(),
  port: z.int(),
  mdc_id: z.int().nullable(),
  secret_ref: z.string().nullable(),
  desired: z.object({ power: z.enum(['on', 'off', 'schedule']), input: z.string().nullable() }),
  out_of_service: z.boolean()
});

export const ScheduledTransition = z.object({ at: Time, room: Id, action: z.enum(['room_on', 'room_off']), source: z.enum(['authored', 'hold']) });

export const RoomSequence = z.object({
  room: Id,
  nodes: z.array(z.object({ node: Id, mac: z.string(), segment: z.string() })),
  panels: z.array(Id),
  room_on: z.object({ wake_stagger_s: z.number(), wait_supervisors_s: z.number(), panel_stagger_s: z.number(), input: z.string().nullable() }),
  room_off: z.object({ blank_first: z.boolean(), panel_stagger_s: z.number() })
});

export const BridgeSpec = z.object({
  schema: z.literal(SPEC_SCHEMA),
  site: Id,
  bridge: Id,
  generation: z.int().min(1),
  issued_at: Time,
  nodes: z.array(
    z.object({
      node: Id,
      mac: z.string(),
      ip: z.string().nullable(),
      segment: z.string(),
      management: z.enum(['supervisor', 'legacy']),
      /** Legacy nodes: what the adapter needs to manage `ove-client` (10-transition.md §3). */
      legacy: z
        .object({
          port: z.int(),
          secret_ref: z.string(),
          outputs: z.array(z.object({ output: Id, connector: z.string(), display_id: z.string(), url: z.string().nullable(), enabled: z.boolean() }))
        })
        .nullable()
    })
  ),
  panels: z.array(BridgePanel),
  schedule: z.object({ horizon_days: z.int(), transitions: z.array(ScheduledTransition) }),
  holds: z.array(z.object({ wall: Id, room: Id, until: Time, by: z.string(), reason: z.string() })),
  sequences: z.array(RoomSequence),
  manual_change_grace: z.record(z.string(), z.string()),
  update_mirror: z.object({ images: z.array(z.string()) }),
  /** Secrets for the bridge only, by `secret_ref`. In production these are encrypted to the bridge's key. */
  secrets: z.record(z.string(), z.string()),
  signature: z.string().optional()
});

export type NodeSpec = z.infer<typeof NodeSpec>;
export type NodeSpecOutput = z.infer<typeof NodeSpecOutput>;
export type BridgeSpec = z.infer<typeof BridgeSpec>;
export type BridgePanel = z.infer<typeof BridgePanel>;
export type RoomSequence = z.infer<typeof RoomSequence>;
export type ScheduledTransition = z.infer<typeof ScheduledTransition>;
