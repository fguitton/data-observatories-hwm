// Sign-in with email codes, console sessions, and OAuth 2.0 authorisation code + PKCE for clients such as Vizzy.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Ctx } from './context';
import { clients, people, type ClientDoc, type PersonDoc, type Principal } from './access';
import { iso, newId, token } from './util';

const CODE_TTL_MS = 10 * 60000;
const CODE_ATTEMPTS = 5;
const SESSION_TTL_MS = 12 * 3600000;
export const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_MS = 30 * 86400000;
const AUTH_CODE_TTL_MS = 60000;

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type CodeDoc = { _id: string; person: string; code_hash: string; expires_at: string; attempts: number };
type SessionDoc = { _id: string; person: string; expires_at: string; created_at: string };
type AuthCodeDoc = { _id: string; person: string; client: string; redirect_uri: string; challenge: string; expires_at: string };
export type ConnectionDoc = { _id: string; id: string; person: string; client: string; granted_at: string; last_used: string | null; refresh_expires_at: string; refresh_hash: string; revoked: boolean };
type AccessDoc = { _id: string; connection: string; person: string; client: string; expires_at: string };

export const connections = (ctx: Ctx) => ctx.store.collection<ConnectionDoc>('connections');

/** Starts email sign-in. Returns the code only in dev mode (it is otherwise only emailed). Unknown emails get the same answer. */
export async function startEmailSignIn(ctx: Ctx, email: string): Promise<string | null> {
  const [p] = await people(ctx).find({ email: email.toLowerCase() });
  const code = String(Math.floor(100000 + Math.random() * 900000));
  if (!p || p.status !== 'active') return ctx.config.dev ? null : null;
  await ctx.store.collection<CodeDoc>('signin_codes').put({ _id: p.id, person: p.id, code_hash: hash(code), expires_at: iso(new Date(ctx.clock().getTime() + CODE_TTL_MS)), attempts: 0 });
  await ctx.mailer.send({ to: [p.email], subject: 'Your OVE-HWM sign-in code', text: `Your sign-in code is ${code}. It expires in 10 minutes.` });
  return ctx.config.dev ? code : null;
}

export async function verifyEmailSignIn(ctx: Ctx, email: string, code: string): Promise<{ person: PersonDoc; session: string } | null> {
  const [p] = await people(ctx).find({ email: email.toLowerCase() });
  if (!p) return null;
  const col = ctx.store.collection<CodeDoc>('signin_codes');
  const c = await col.get(p.id);
  if (!c || c.expires_at < iso(ctx.clock()) || c.attempts >= CODE_ATTEMPTS) return null;
  if (!safeEqual(c.code_hash, hash(code))) {
    await col.patch(p.id, { attempts: c.attempts + 1 });
    return null;
  }
  await col.delete(p.id);
  if (p.status !== 'active' || (p.expires_at && p.expires_at < iso(ctx.clock()))) return null;
  const session = token();
  await ctx.store.collection<SessionDoc>('sessions').put({ _id: hash(session), person: p.id, created_at: iso(ctx.clock()), expires_at: iso(new Date(ctx.clock().getTime() + SESSION_TTL_MS)) });
  await people(ctx).patch(p.id, { last_seen: iso(ctx.clock()) });
  return { person: p, session };
}

export async function personForSession(ctx: Ctx, session: string): Promise<PersonDoc | null> {
  const s = await ctx.store.collection<SessionDoc>('sessions').get(hash(session));
  if (!s || s.expires_at < iso(ctx.clock())) return null;
  return people(ctx).get(s.person);
}
export async function endSession(ctx: Ctx, session: string) {
  await ctx.store.collection<SessionDoc>('sessions').delete(hash(session));
}

export async function clientBySubject(ctx: Ctx, subject: string): Promise<ClientDoc | null> {
  const [c] = await clients(ctx).find({ certificate_subject: subject });
  return c ?? null;
}

// ── OAuth ──

export async function issueAuthCode(ctx: Ctx, person: string, client: ClientDoc, redirect_uri: string, challenge: string): Promise<string> {
  const code = token();
  await ctx.store.collection<AuthCodeDoc>('oauth_codes').put({ _id: hash(code), person, client: client.id, redirect_uri, challenge, expires_at: iso(new Date(ctx.clock().getTime() + AUTH_CODE_TTL_MS)) });
  return code;
}

async function issueTokens(ctx: Ctx, conn: ConnectionDoc) {
  const access = token();
  const refresh = token();
  const now = ctx.clock().getTime();
  await ctx.store.collection<AccessDoc>('oauth_access').put({ _id: hash(access), connection: conn.id, person: conn.person, client: conn.client, expires_at: iso(new Date(now + ACCESS_TTL_S * 1000)) });
  await connections(ctx).patch(conn.id, { refresh_hash: hash(refresh), refresh_expires_at: iso(new Date(now + REFRESH_TTL_MS)), last_used: iso(ctx.clock()) });
  return { access_token: access, token_type: 'Bearer' as const, expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: 'facility' };
}

export async function exchangeCode(ctx: Ctx, client: ClientDoc, code: string, redirect_uri: string, verifier: string) {
  const col = ctx.store.collection<AuthCodeDoc>('oauth_codes');
  const c = await col.get(hash(code));
  if (!c) return null;
  await col.delete(c._id); // single use
  if (c.client !== client.id || c.redirect_uri !== redirect_uri || c.expires_at < iso(ctx.clock())) return null;
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  if (!safeEqual(challenge, c.challenge)) return null;
  const id = newId('conn');
  const conn: ConnectionDoc = { _id: id, id, person: c.person, client: client.id, granted_at: iso(ctx.clock()), last_used: null, refresh_expires_at: '', refresh_hash: '', revoked: false };
  await connections(ctx).put(conn);
  return issueTokens(ctx, conn);
}

export async function refreshTokens(ctx: Ctx, client: ClientDoc, refresh: string) {
  const [conn] = await connections(ctx).find({ refresh_hash: hash(refresh) });
  if (!conn || conn.revoked || conn.client !== client.id || conn.refresh_expires_at < iso(ctx.clock())) return null;
  return issueTokens(ctx, conn); // rotates the refresh token
}

export async function revokeToken(ctx: Ctx, tok: string) {
  const h = hash(tok);
  const a = await ctx.store.collection<AccessDoc>('oauth_access').get(h);
  if (a) await revokeConnection(ctx, a.connection);
  const [conn] = await connections(ctx).find({ refresh_hash: h });
  if (conn) await revokeConnection(ctx, conn.id);
}

export async function revokeConnection(ctx: Ctx, id: string) {
  await connections(ctx).patch(id, { revoked: true });
  await ctx.store.collection<AccessDoc>('oauth_access').deleteMany({ connection: id });
}

/** A bearer token is valid only when presented by the client it was issued to. */
export async function principalForBearer(ctx: Ctx, tok: string, client: ClientDoc | null): Promise<Principal | null> {
  const a = await ctx.store.collection<AccessDoc>('oauth_access').get(hash(tok));
  if (!a || a.expires_at < iso(ctx.clock())) return null;
  const conn = await connections(ctx).get(a.connection);
  if (!conn || conn.revoked) return null;
  if (!client || client.id !== a.client) return null;
  const person = await people(ctx).get(a.person);
  if (!person) return null;
  await connections(ctx).patch(conn.id, { last_used: iso(ctx.clock()) });
  return { kind: 'person', person, via: 'delegated', client, connection: conn.id };
}
