// Node supervisor entry point: runs as an unprivileged systemd service with no listening port.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { enrolmentCode, exportPrivatePem, fingerprint, generateKeys, importPrivatePem, importPublicPem, nodeIdFromHostname, publicFromPrivate } from '@ove/spec-schema';
import { LinuxPlatform } from './platform/linux';
import { Supervisor } from './supervisor';

const env = process.env;
const keyPath = env.OVE_NODE_KEY ?? '/var/lib/ove/identity/node.pem';
// First boot: create the node key (TPM-sealed in production; see README). Its short code goes on the screens until an
// administrator enrols the machine in the console.
if (!existsSync(keyPath)) {
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, exportPrivatePem(generateKeys().privateKey), { mode: 0o600 });
}
const privateKey = importPrivatePem(readFileSync(keyPath, 'utf8'));
const read = (p: string, fallback: string) => (existsSync(p) ? readFileSync(p, 'utf8').trim() : fallback);
const platform = new LinuxPlatform({
  chromium: env.OVE_CHROMIUM ?? '/usr/bin/chromium',
  profilesDir: env.OVE_PROFILES ?? '/var/lib/ove/profiles',
  policyFile: env.OVE_POLICY_FILE ?? '/etc/chromium/policies/managed/ove.json',
  dataDir: env.OVE_DATA ?? '/var/lib/ove',
  imageVersionFile: env.OVE_IMAGE_VERSION_FILE ?? '/etc/ove-image-version',
  serial: read('/sys/class/dmi/id/product_serial', 'unknown'),
  mac: read(`/sys/class/net/${env.OVE_NIC ?? 'eth0'}/address`, '00:00:00:00:00:00')
});
const sup = new Supervisor({
  // the same settings on every machine: the node id is the host name unless set
  id: env.OVE_NODE_ID ?? nodeIdFromHostname(hostname()),
  privateKey,
  controllerKey: importPublicPem(readFileSync(env.OVE_CONTROLLER_KEY ?? '/etc/ove/controller.pub.pem', 'utf8')),
  url: env.OVE_SESSION_URL ?? 'ws://ove-bridge.local:8443/node',
  ingestUrl: env.OVE_INGEST_URL ?? null,
  platform,
  stateDir: env.OVE_STATE ?? '/var/lib/ove/state',
  bootId: read('/proc/sys/kernel/random/boot_id', crypto.randomUUID())
});
const fp = fingerprint(publicFromPrivate(privateKey));
console.log(`[supervisor] key ${fp} (enrolment code ${enrolmentCode(fp)})`);
await sup.start();
