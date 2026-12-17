// Canonical JSON and Ed25519 signatures for specs, operations and device authentication.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

/** Deterministic JSON: object keys sorted, `undefined` dropped, the top-level `signature` field excluded. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value, true));
}

function sortKeys(value: unknown, top = false): unknown {
  if (Array.isArray(value)) return value.map((v) => sortKeys(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (top && key === 'signature') continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export type KeyPair = { privateKey: KeyObject; publicKey: KeyObject };

export function generateKeys(): KeyPair {
  return generateKeyPairSync('ed25519');
}

export function exportPrivatePem(key: KeyObject): string {
  return key.export({ type: 'pkcs8', format: 'pem' }).toString();
}
export function exportPublicPem(key: KeyObject): string {
  return key.export({ type: 'spki', format: 'pem' }).toString();
}
export function importPrivatePem(pem: string): KeyObject {
  return createPrivateKey(pem);
}
export function importPublicPem(pem: string): KeyObject {
  return createPublicKey(pem);
}
export function publicFromPrivate(key: KeyObject): KeyObject {
  return createPublicKey(key);
}

/** `sha256:<hex>` over the public key's SPKI DER: what a node shows on its Not enrolled screen. */
export function fingerprint(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return 'sha256:' + createHash('sha256').update(der).digest('hex');
}

export function signBytes(privateKey: KeyObject, data: string | Uint8Array): string {
  return sign(null, typeof data === 'string' ? Buffer.from(data) : data, privateKey).toString('base64');
}
export function verifyBytes(publicKey: KeyObject, data: string | Uint8Array, signature: string): boolean {
  try {
    return verify(null, typeof data === 'string' ? Buffer.from(data) : data, publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

/** Returns a copy of `doc` with `signature` over its canonical JSON. */
export function signDocument<T extends object>(privateKey: KeyObject, doc: T): T & { signature: string } {
  return { ...doc, signature: signBytes(privateKey, canonicalJson(doc)) };
}
export function verifyDocument<T extends { signature?: string }>(publicKey: KeyObject, doc: T): boolean {
  if (!doc.signature) return false;
  return verifyBytes(publicKey, canonicalJson(doc), doc.signature);
}

export function sha256Hex(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}
