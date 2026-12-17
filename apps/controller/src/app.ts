import type { KeyObject } from 'node:crypto';
import { generateKeys, publicFromPrivate } from '@ove/spec-schema';
import type { Store } from '@ove/store';
import { Bus } from './bus';
import { defaultConfig, type Config, type Ctx, type Mail, type Mailer } from './context';
import { grants, people } from './access';
import { Hwm } from './hwm';
import { iso, newId } from './util';

/** Keeps every mail in the `outbox` collection and logs it. A college-relay SMTP transport plugs in here (Q25). */
export class OutboxMailer implements Mailer {
  constructor(private store: Store, private log = true) {}
  async send(mail: Mail) {
    await this.store.collection<Mail & { _id: string; at: string }>('outbox').put({ _id: newId('mail'), at: iso(new Date()), ...mail });
    if (this.log) console.log(`[mail] to ${mail.to.join(', ')}: ${mail.subject}`);
  }
}

export function createController(opts: { store: Store; config?: Partial<Config>; privateKey?: KeyObject; secrets?: Record<string, string>; clock?: () => Date; mailer?: Mailer }): Hwm {
  const privateKey = opts.privateKey ?? generateKeys().privateKey;
  const ctx: Ctx = {
    config: defaultConfig(opts.config),
    store: opts.store,
    bus: new Bus(),
    clock: opts.clock ?? (() => new Date()),
    keys: { privateKey, publicKey: publicFromPrivate(privateKey) },
    secrets: new Map(Object.entries(opts.secrets ?? {})),
    topo: null,
    desired: null,
    mailer: opts.mailer ?? new OutboxMailer(opts.store)
  };
  return new Hwm(ctx);
}

/** Creates an Administrator when there is none (first run, and the two recovery accounts later). */
export async function bootstrapAdmin(hwm: Hwm, email: string, name = 'Administrator') {
  const ctx = hwm.ctx;
  if ((await grants(ctx).count({ role: 'administrator' })) > 0) return null;
  const id = 'p-' + email.split('@')[0]!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  await people(ctx).put({ _id: id, id, name, email: email.toLowerCase(), status: 'active', source: 'local', expires_at: null, last_seen: null });
  const gid = newId('gr');
  await grants(ctx).put({ _id: gid, id: gid, subject: { kind: 'person', id }, role: 'administrator', scope: { kind: 'all', id: null }, granted_by: id, reason: 'bootstrap', created_at: iso(ctx.clock()), expires_at: null, last_used: null });
  return id;
}
