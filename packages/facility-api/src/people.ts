import { z } from 'zod';
import { Id, Time } from './common';
import { OperationKind } from './operations';

export const Role = z.enum(['viewer', 'operator', 'room_power', 'engineer', 'administrator']);
export const Scope = z.object({ kind: z.enum(['all', 'site', 'room', 'wall']), id: Id.nullable() });

export const Person = z.object({
  id: Id, name: z.string(), email: z.email(),
  status: z.enum(['active', 'suspended', 'expired']),
  source: z.enum(['local', 'college']),
  expires_at: Time.nullable(), last_seen: Time.nullable()
});

export const Grant = z.object({
  id: z.string(),
  subject: z.object({ kind: z.enum(['person', 'group']), id: z.string() }),
  role: Role, scope: Scope,
  granted_by: Id, reason: z.string(), created_at: Time, expires_at: Time.nullable(),
  last_used: Time.nullable()
});

export const ClientScope = z.enum(['facility:read', 'console:read', 'operations:delegated', 'operations:direct']);
export const Client = z.object({
  id: Id, kind: z.enum(['vizzy', 'automation', 'bridge', 'node']),
  certificate_subject: z.string(), scopes: z.array(ClientScope), owner: Id, active: z.boolean(),
  /** Added in 1.0.0-draft.2: OAuth redirect URIs for clients that run the connect flow. */
  redirect_uris: z.array(z.url()).default([])
});

export const Connection = z.object({
  id: z.string(), person: Id, client: Id,
  granted_at: Time, last_used: Time.nullable(), refresh_expires_at: Time
});

export const Me = z.object({ person: Person, grants: z.array(Grant) });

export const AllowedActions = z.array(z.object({ target: Id, kinds: z.array(OperationKind), holds: z.boolean() }));

export const AuditRecord = z.object({
  id: z.string(), time: Time,
  actor: z.object({ kind: z.enum(['person', 'client']), id: z.string() }),
  via: z.enum(['console', 'api', 'delegated']),
  via_client: Id.nullable(),
  action: z.string(), targets: z.array(z.string()),
  reason: z.string().nullable(), outcome: z.enum(['allowed', 'denied', 'succeeded', 'failed']),
  operation: z.string().nullable()
});
