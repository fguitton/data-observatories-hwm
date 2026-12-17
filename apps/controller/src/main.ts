// OVE-HWM controller entry point. Configuration is by environment; see apps/controller/README.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { exportPrivatePem, exportPublicPem, fingerprint, generateKeys, importPrivatePem, publicFromPrivate } from '@ove/spec-schema';
import { openStore } from '@ove/store';
import { serve } from './api/server';
import { bootstrapAdmin, createController, SmtpMailer } from './app';
import { readConfigFrom } from './desired/validate';

const env = process.env;
const dev = env.HWM_DEV === '1';

function signingKey() {
  const path = env.HWM_SIGNING_KEY ?? (dev ? 'var/controller-signing.pem' : null);
  if (!path) throw new Error('HWM_SIGNING_KEY is required (PEM, Ed25519)');
  if (!existsSync(path)) {
    if (!dev) throw new Error(`signing key ${path} not found`);
    mkdirSync(dirname(path), { recursive: true });
    const k = generateKeys();
    writeFileSync(path, exportPrivatePem(k.privateKey), { mode: 0o600 });
    writeFileSync(path.replace(/\.pem$/, '.pub.pem'), exportPublicPem(k.publicKey));
    console.log(`[controller] dev: generated a signing key at ${path}`);
  }
  return importPrivatePem(readFileSync(path, 'utf8'));
}

const store = await openStore(env.HWM_STORE ?? (dev ? 'memory:' : 'mongodb://127.0.0.1:27017'));
const privateKey = signingKey();
const hwm = createController({
  store,
  privateKey,
  mailer: env.HWM_SMTP_URL ? new SmtpMailer(store, env.HWM_SMTP_URL, env.HWM_MAIL_FROM ?? 'OVE-HWM <hwm@localhost>') : undefined,
  secrets: env.HWM_SECRETS ? JSON.parse(readFileSync(env.HWM_SECRETS, 'utf8')) : {},
  config: {
    dev,
    publicUrl: env.HWM_PUBLIC_URL ?? 'http://127.0.0.1:8080',
    consoleUrl: env.HWM_CONSOLE_URL ?? 'http://127.0.0.1:3000',
    clientCertHeader: env.HWM_CLIENT_CERT_HEADER ?? null,
    build: env.HWM_BUILD ?? 'dev',
    ...(env.HWM_FRAME_STALE_AFTER_MS ? { frameStaleAfterMs: Number(env.HWM_FRAME_STALE_AFTER_MS) } : {}),
    ...(env.HWM_FRAME_WATCH_MAX ? { frameWatchMax: Number(env.HWM_FRAME_WATCH_MAX) } : {})
  }
});

// The configuration is in MongoDB. A seed (a YAML or JSON file, or a folder of objects) is imported only when MongoDB
// holds none yet, at installation; after that it is changed in the console or through the API.
const seedPath = env.HWM_CONFIG_SEED ?? null;
if (seedPath) {
  try {
    const r = await hwm.config.seed(readConfigFrom(seedPath), `seed:${seedPath}`);
    if (r.seeded) console.log(`[controller] imported the configuration from ${seedPath} as version 1`);
  } catch (e) {
    console.error(`[controller] the seed ${seedPath} was not imported: ${(e as Error).message}`);
  }
}
const { version } = await hwm.config.load();
console.log(version ? `[controller] configuration version ${version}` : '[controller] no configuration yet: import one in the console (Configuration) or with PUT /api/v1/configuration');
if (env.HWM_BOOTSTRAP_ADMIN) {
  const id = await bootstrapAdmin(hwm, env.HWM_BOOTSTRAP_ADMIN);
  if (id) console.log(`[controller] created Administrator ${id} <${env.HWM_BOOTSTRAP_ADMIN}>`);
}
hwm.startBackground();
const server = serve(hwm, Number(env.HWM_PORT ?? 8080), env.HWM_HOST ?? '0.0.0.0');
console.log(`[controller] listening on ${server.url} — spec signing key ${fingerprint(publicFromPrivate(privateKey))}`);
