// Node supervisor entry point. Linux: an unprivileged systemd service with no listening port. Windows: a process in
// the auto-logged-on user session, started at logon by a GPO scheduled task (docs/windows-node.md).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { enrolmentCode, exportPrivatePem, fingerprint, generateKeys, importPrivatePem, importPublicPem, nodeIdFromHostname, publicFromPrivate } from '@ove/spec-schema';
import { LinuxPlatform } from './platform/linux';
import type { Platform } from './platform/types';
import { PowerShellHost } from './platform/windows-host';
import { readLine, WindowsPlatform } from './platform/windows';
import { Supervisor } from './supervisor';

const env = process.env;
const windows = process.platform === 'win32';
const base = env.OVE_DATA ?? (windows ? join(env.ProgramData ?? 'C:\\ProgramData', 'OVE-HWM') : '/var/lib/ove');
const keyPath = env.OVE_NODE_KEY ?? join(base, 'identity', 'node.pem');
// First boot: create the node key (TPM-sealed in production; see README). Its short code goes on the screens until an
// administrator enrols the machine in the console.
if (!existsSync(keyPath)) {
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, exportPrivatePem(generateKeys().privateKey), { mode: 0o600 });
}
const privateKey = importPrivatePem(readFileSync(keyPath, 'utf8'));

let platform: Platform;
let bootId: string;
if (windows) {
  const host = new PowerShellHost();
  const machine = await host.machine().catch(() => ({ serial: '', maker: '', model: '' }));
  const nic = Object.entries(networkInterfaces()).find(([name, a]) => (env.OVE_NIC ? name === env.OVE_NIC : a?.some((x) => !x.internal && x.family === 'IPv4')));
  platform = new WindowsPlatform({
    browser: env.OVE_BROWSER,
    profilesDir: env.OVE_PROFILES ?? join(base, 'profiles'),
    dataDir: base,
    serial: machine.serial || 'unknown',
    model: [machine.maker, machine.model].filter(Boolean).join(' ') || null,
    mac: nic?.[1]?.find((x) => !x.internal)?.mac ?? '00:00:00:00:00:00',
    capture: env.OVE_CAPTURE === 'page' ? 'page' : 'screen',
    imageVersion: env.OVE_IMAGE_VERSION,
    host
  });
  // no boot id on Windows: the boot time, to the minute, changes on every boot and only then
  bootId = `boot-${Math.round((Date.now() / 1000 - uptime()) / 60)}`;
} else {
  const read = (p: string, fallback: string) => (existsSync(p) ? readFileSync(p, 'utf8').trim() : fallback);
  platform = new LinuxPlatform({
    chromium: env.OVE_CHROMIUM ?? '/usr/bin/chromium',
    profilesDir: env.OVE_PROFILES ?? '/var/lib/ove/profiles',
    policyFile: env.OVE_POLICY_FILE ?? '/etc/chromium/policies/managed/ove.json',
    dataDir: base,
    imageVersionFile: env.OVE_IMAGE_VERSION_FILE ?? '/etc/ove-image-version',
    serial: read('/sys/class/dmi/id/product_serial', 'unknown'),
    mac: read(`/sys/class/net/${env.OVE_NIC ?? 'eth0'}/address`, '00:00:00:00:00:00')
  });
  bootId = read('/proc/sys/kernel/random/boot_id', crypto.randomUUID());
}
const sup = new Supervisor({
  // the same settings on every machine: the node id is the host name unless set
  id: env.OVE_NODE_ID ?? nodeIdFromHostname(hostname()),
  privateKey,
  controllerKey: importPublicPem(readFileSync(env.OVE_CONTROLLER_KEY ?? (windows ? join(base, 'controller.pub.pem') : '/etc/ove/controller.pub.pem'), 'utf8')),
  url: env.OVE_SESSION_URL ?? (windows ? readLine(join(base, 'session-url'), 'ws://ove-bridge.local:8443/node') : 'ws://ove-bridge.local:8443/node'),
  ingestUrl: env.OVE_INGEST_URL ?? null,
  platform,
  stateDir: env.OVE_STATE ?? join(base, 'state'),
  bootId
});
const fp = fingerprint(publicFromPrivate(privateKey));
console.log(`[supervisor] key ${fp} (enrolment code ${enrolmentCode(fp)})`);
await sup.start();
