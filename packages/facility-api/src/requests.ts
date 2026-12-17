// Request bodies and small responses that the draft route table named but did not define.
import { z } from 'zod';
import { Id, Time } from './common';
import { ClientScope, Role, Scope } from './people';
import { BridgeState, NodeState, OutputState, PanelState, WallSummary } from './state';
import { Operation } from './operations';
import { Frame } from './frames';

export const PersonRequest = z.object({
  id: Id,
  name: z.string().min(1).max(200),
  email: z.email(),
  expires_at: Time.nullable().default(null)
});
export const PersonPatch = z
  .object({
    name: z.string().min(1).max(200),
    status: z.enum(['active', 'suspended']),
    expires_at: Time.nullable()
  })
  .partial();

export const GrantRequest = z.object({
  subject: z.object({ kind: z.literal('person'), id: Id }),
  role: Role,
  scope: Scope,
  reason: z.string().min(3).max(500),
  expires_at: Time.nullable()
});

export const ClientRequest = z.object({
  id: Id,
  kind: z.enum(['vizzy', 'automation']),
  certificate_subject: z.string().min(1).max(256),
  scopes: z.array(ClientScope),
  owner: Id,
  redirect_uris: z.array(z.url()).default([])
});
export const ClientPatch = z.object({ scopes: z.array(ClientScope), active: z.boolean(), redirect_uris: z.array(z.url()) }).partial();

export const TopologyVersion = z.object({ generation: z.int() });
export const Health = z.object({ ok: z.boolean() });
export const Version = z.object({ api: z.string(), package: z.string(), build: z.string() });

/** Names of server-sent events on `/state/stream`, `/events/stream` and `/alerts/stream`. */
export const StateStreamEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output'), data: OutputState }),
  z.object({ type: z.literal('node'), data: NodeState }),
  z.object({ type: z.literal('panel'), data: PanelState }),
  z.object({ type: z.literal('bridge'), data: BridgeState }),
  z.object({ type: z.literal('wall_summary'), data: WallSummary }),
  z.object({ type: z.literal('operation'), data: Operation }),
  /** A new image, or a confirmation that the screen is unchanged (same `version`, later `checked_at`). Fetch the image only when `version` changed. */
  z.object({ type: z.literal('frame'), data: Frame })
]);

export const ScheduleQuery = z.object({ room: Id.optional(), from: Time.optional(), to: Time.optional() });
export const SeriesQuery = z.object({
  targets: z.string().min(1),
  metric: z.enum(['temp_c', 'cpu_pct', 'mem_pct', 'connected', 'outputs_loaded', 'crashes']),
  from: Time,
  to: Time,
  step: z.string().regex(/^\d+[smh]$/).default('60s')
});

/** OAuth 2.0 authorisation-code flow with PKCE (08-users-and-access.md). */
export const TokenRequest = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: z.string(),
    redirect_uri: z.url(),
    client_id: Id,
    code_verifier: z.string().min(43).max(128)
  }),
  z.object({ grant_type: z.literal('refresh_token'), refresh_token: z.string(), client_id: Id })
]);
export const TokenResponse = z.object({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.int(),
  refresh_token: z.string(),
  scope: z.string()
});
