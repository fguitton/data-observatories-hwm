// OVE-HWM controller entry point. Configuration is by environment; see apps/controller/README.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { exportPrivatePem, exportPublicPem, fingerprint, generateKeys, importPrivatePem, publicFromPrivate } from '@ove/spec-schema';
import { openStore } from '@ove/store';
import { serve } from './api/server';
import { bootstrapAdmin, createController, SmtpMailer } from './app';
import { directorySource, gitSource, type FileSource } from './desired/loader';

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

async function source(): Promise<FileSource> {
  if (env.HWM_DESIRED_GIT) return gitSource(env.HWM_DESIRED_GIT, env.HWM_DESIRED_REF ?? 'refs/heads/main', env.HWM_REQUIRE_SIGNED !== '0');
  return directorySource(env.HWM_DESIRED_STATE ?? 'docs/spec/examples/desired-state');
}

let lastRevision = '';
async function reload() {
  try {
    const src = await source();
    if (src.revision === lastRevision && src.revision !== 'working-tree') return;
    const res = await hwm.loadDesired(src);
    if (res.ok) lastRevision = src.revision;
    else console.error(`[controller] desired state ${src.revision} rejected:\n` + res.issues.map((i) => `  ${i.file} ${i.path}: ${i.message}`).join('\n'));
  } catch (e) {
    console.error('[controller] cannot read desired state:', (e as Error).message);
  }
}

await reload();
setInterval(reload, Number(env.HWM_DESIRED_POLL_S ?? 60) * 1000);
if (env.HWM_BOOTSTRAP_ADMIN) {
  const id = await bootstrapAdmin(hwm, env.HWM_BOOTSTRAP_ADMIN);
  if (id) console.log(`[controller] created Administrator ${id} <${env.HWM_BOOTSTRAP_ADMIN}>`);
}
hwm.startBackground();
const server = serve(hwm, Number(env.HWM_PORT ?? 8080), env.HWM_HOST ?? '0.0.0.0');
console.log(`[controller] listening on ${server.url} — spec signing key ${fingerprint(publicFromPrivate(privateKey))}`);
