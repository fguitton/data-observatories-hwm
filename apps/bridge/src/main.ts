// Site bridge entry point (bridge mode). One outbound connection to the controller; nodes connect here.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { exportPrivatePem, fingerprint, generateKeys, importPrivatePem, importPublicPem, publicFromPrivate } from '@ove/spec-schema';
import { Bridge } from './bridge';

const env = process.env;
const keyPath = env.OVE_BRIDGE_KEY ?? '/var/lib/ove/identity/bridge.pem';
if (!existsSync(keyPath)) {
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, exportPrivatePem(generateKeys().privateKey), { mode: 0o600 });
}
const privateKey = importPrivatePem(readFileSync(keyPath, 'utf8'));
console.log(`[bridge] fingerprint ${fingerprint(publicFromPrivate(privateKey))} (enrol it in sites/<site>.yaml)`);
const bridge = new Bridge({
  id: env.OVE_BRIDGE_ID ?? 'unknown',
  privateKey,
  controllerKey: importPublicPem(readFileSync(env.OVE_CONTROLLER_KEY ?? '/etc/ove/controller.pub.pem', 'utf8')),
  controllerUrl: env.OVE_CONTROLLER_URL ?? 'wss://ove-hwm.example/device',
  listen: { hostname: env.OVE_LISTEN_HOST ?? '0.0.0.0', port: Number(env.OVE_LISTEN_PORT ?? 8443) },
  stateDir: env.OVE_STATE ?? '/var/lib/ove/bridge',
  active: env.OVE_BRIDGE_ACTIVE !== '0'
});
await bridge.start();
console.log(`[bridge] nodes connect to :${bridge.nodePort}/node`);
