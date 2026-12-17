import { z } from 'zod';
import { Annotations, Id, Level, Severity, Time } from './common';

export const EventSource = z.enum([
  'console', 'exception', 'load', 'crash', 'kernel', 'gpu', 'display',
  'panel', 'operation', 'spec', 'drift', 'alert', 'audit', 'bridge'
]);

export const Event = z.object({
  id: z.string(),
  time: Time,
  source: EventSource,
  level: Level,
  message: z.string().max(8192),
  site: Id, room: Id.nullable(), wall: Id.nullable(),
  c: z.int().nullable(), r: z.int().nullable(),
  node: Id.nullable(), output: Id.nullable(), panel: Id.nullable(),
  spec_generation: z.int().nullable(),
  annotations: Annotations,
  producer: z.string(),          // certificate subject of the producer
  boot_id: z.string().nullable(),
  seq: z.int().nullable(),
  clock_flagged: z.boolean()
});

export const EventQuery = z.object({
  site: Id.optional(), room: Id.optional(), wall: Id.optional(),
  positions: z.string().regex(/^\d+:\d+(,\d+:\d+)*$/).optional(),
  node: Id.optional(), output: Id.optional(), panel: Id.optional(),
  from: Time.optional(), to: Time.optional(),
  sources: z.string().optional(),            // comma list of EventSource
  min_level: Level.optional(),
  annotation: z.string().regex(/^[\w-]+\.[\w-]+:.+$/).optional(),
  text: z.string().max(200).optional(),
  cursor: z.string().optional(),
  limit: z.int().min(1).max(500).optional()
});

export const AlertRule = z.enum([
  'node_offline', 'output_crash_loop', 'drift_unresolved', 'missed_power_transition',
  'panel_unreachable', 'disk_low', 'clock_offset', 'bridge_offline', 'wan_down'
]);

export const Alert = z.object({
  id: z.string(), rule: AlertRule, severity: Severity, targets: z.array(Id),
  opened_at: Time, closed_at: Time.nullable(),
  acknowledged_by: Id.nullable(), last_event: z.string().nullable()
});
