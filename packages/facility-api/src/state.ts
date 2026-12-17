import { z } from 'zod';
import { Annotations, Drift, Id, Observed, Severity, Time } from './common';

export const OutputState = Observed.extend({
  output: Id, wall: Id.nullable(), c: z.int().nullable(), r: z.int().nullable(),
  enabled: z.boolean(),
  browser: z.object({
    running: z.boolean(),
    loaded: z.boolean(),
    url_matches: z.boolean(),
    last_error: z.string().nullable(),
    crashes_24h: z.int(),
    last_crash_at: Time.nullable()
  }).nullable(),              // null for legacy nodes where it is unknown
  annotations: Annotations,
  drift: z.array(Drift)
});

export const NodeState = Observed.extend({
  node: Id, connected: z.boolean(), last_seen: Time.nullable(),
  legacy: z.boolean(),
  image_version: z.string().nullable(),
  spec: z.object({ desired_generation: z.int(), observed_generation: z.int().nullable(), stale: z.boolean() }).nullable(),
  uptime_s: z.int().nullable(), cpu_pct: z.number().nullable(), mem_pct: z.number().nullable(),
  temp_c: z.number().nullable(), disk_free_pct: z.number().nullable(), clock_offset_ms: z.number().nullable(),
  drift: z.array(Drift)
});

export const PanelState = Observed.extend({
  panel: Id, reachable: z.boolean(),
  power: z.enum(['on', 'off', 'standby', 'warming', 'cooling', 'unknown']),
  input: z.string().nullable(),
  temp_c: z.number().nullable(),
  errors: z.array(z.string()),
  manual_change: z.object({ since: Time, grace_until: Time.nullable() }).nullable(),
  drift: z.array(Drift)
});

export const BridgeState = Observed.extend({
  bridge: Id, connected: z.boolean(), version: z.string(),
  uptime_s: z.int(), wan_ok: z.boolean(), buffer_bytes: z.int()
});

export const Attention = z.object({
  severity: Severity, target: Id, text_key: z.string(), since: Time
});

export const WallSummary = Observed.extend({
  wall: Id, outputs_total: z.int(), outputs_ok: z.int(), attention: z.array(Attention)
});

export const StateSnapshot = z.object({
  outputs: z.array(OutputState), nodes: z.array(NodeState), panels: z.array(PanelState),
  bridges: z.array(BridgeState), walls: z.array(WallSummary)
});

export const SeriesMetric = z.enum(['temp_c', 'cpu_pct', 'mem_pct', 'connected', 'outputs_loaded', 'crashes']);
export const Series = z.array(z.object({
  target: Id, metric: SeriesMetric, points: z.array(z.tuple([Time, z.number().nullable()]))
}));
