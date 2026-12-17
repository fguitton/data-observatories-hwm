import { z } from 'zod';
import { Id, Time } from './common';

const base = {
  targets: z.array(Id).min(1).max(256),
  idempotency_key: z.string().min(16).max(128),
  reason: z.string().min(3).max(500),
  preview: z.boolean().default(false)
};

/** One envelope; `params` is keyed by `kind`. There are no per-target or "All" variants. */
export const OperationRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('wake'), params: z.object({}).strict(), ...base }),
  z.object({ kind: z.literal('reboot'), params: z.object({}).strict(), ...base }),
  z.object({ kind: z.literal('restart_output'), params: z.object({}).strict(), ...base }),
  z.object({ kind: z.literal('reload_output'), params: z.object({}).strict(), ...base }),
  z.object({ kind: z.literal('identify'), params: z.object({ seconds: z.int().min(5).max(120).default(30) }), ...base }),
  z.object({ kind: z.literal('panel_power'), params: z.object({ power: z.enum(['on', 'off']) }), ...base }),
  z.object({ kind: z.literal('panel_input'), params: z.object({ input: z.string() }), ...base }),
  z.object({ kind: z.literal('room_power'), params: z.object({ power: z.enum(['on', 'off']) }), ...base }),
  z.object({ kind: z.literal('capture'), params: z.object({ max_w: z.int().max(960).default(480), max_h: z.int().max(540).default(270) }), ...base }),
  z.object({ kind: z.literal('diagnostics_bundle'), params: z.object({ from: Time, to: Time }), ...base })
]);
export const OperationKind = z.enum([
  'wake', 'reboot', 'restart_output', 'reload_output', 'identify',
  'panel_power', 'panel_input', 'room_power', 'capture', 'diagnostics_bundle'
]);

export const Step = z.object({
  name: z.string(),
  status: z.enum(['pending', 'passed', 'failed', 'skipped']),
  at: Time.nullable().optional(),
  detail: z.string().nullable().optional(),
  /** Added in 1.0.0-draft.2: the target a step checks, when an operation has several. */
  target: Id.nullable().optional()
});

export const Operation = z.object({
  id: z.string(),
  kind: OperationKind,
  targets: z.array(Id),
  affects: z.object({ outputs: z.array(Id), panels: z.array(Id), walls: z.array(Id) }),
  preview: z.boolean(),
  status: z.enum(['preview', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'deadline_exceeded']),
  steps: z.array(Step),
  requested_by: z.object({ person: Id.nullable(), via: Id }),
  reason: z.string(),
  result: z.object({
    captures: z.array(z.object({ output: Id, id: z.string(), width: z.int(), height: z.int(), taken_at: Time })).optional(),
    bundle: z.string().optional()
  }).nullable(),
  created_at: Time, finished_at: Time.nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable()
});

export const Hold = z.object({
  id: z.string(), wall: Id, until: Time, reason: z.string(),
  by: z.object({ person: Id.nullable(), via: Id }), created_at: Time
});
export const HoldRequest = z.object({ wall: Id, until: Time, reason: z.string().min(3).max(500) });

export const Transition = z.object({
  at: Time, room: Id, action: z.enum(['room_on', 'room_off']), source: z.enum(['authored', 'hold'])
});
