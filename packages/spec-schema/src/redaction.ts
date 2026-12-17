// Redaction applied on the device before telemetry leaves it (09-telemetry.md).
export const MAX_MESSAGE_BYTES = 8192;

const TOKEN_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bAuthorization:\s*[^\r\n]+/gi,
  /\b(?:Set-)?Cookie:\s*[^\r\n]+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(?:api[_-]?key|token|secret|password|passwd|session)=([^&\s"']+)/gi,
  /\b[A-Fa-f0-9]{40,}\b/g // long hex secrets
];

/** Strip query strings except allowlisted keys. Fragments are dropped. */
export function redactUrl(raw: string, allow: string[]): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return raw;
  }
  const kept = new URLSearchParams();
  for (const [k, v] of url.searchParams) if (allow.includes(k)) kept.append(k, v);
  url.search = kept.toString();
  url.hash = '';
  return url.toString();
}

export function redactMessage(message: string, allow: string[]): string {
  let out = message.replace(/\bhttps?:\/\/[^\s"'<>)]+/g, (m) => redactUrl(m, allow));
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, (m) => {
      const eq = m.indexOf('=');
      if (eq > 0 && !m.startsWith('Bearer') && !/^(authorization|cookie|set-cookie):/i.test(m)) return m.slice(0, eq + 1) + '[redacted]';
      const colon = m.indexOf(':');
      if (colon > 0 && /^(authorization|cookie|set-cookie)/i.test(m)) return m.slice(0, colon + 1) + ' [redacted]';
      return '[redacted]';
    });
  }
  return capBytes(out, MAX_MESSAGE_BYTES);
}

export function capBytes(text: string, max: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const suffix = '…[truncated]';
  let cut = max - Buffer.byteLength(suffix);
  // step back to a UTF-8 boundary
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
  return bytes.subarray(0, cut).toString() + suffix;
}

/** Token bucket per key: `rate` records per second, with a drop counter. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  dropped = 0;
  constructor(private rate: number, private now: () => number = () => Date.now()) {}
  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.rate, at: t };
    b.tokens = Math.min(this.rate, b.tokens + ((t - b.at) / 1000) * this.rate);
    b.at = t;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return true;
    }
    this.dropped++;
    return false;
  }
}

const CONTEXT_PREFIX = '[vizzy-context] ';

/** Parse a `[vizzy-context] {json}` console line into opaque string fields, or null. Never interprets the fields. */
export function parseContextMarker(message: string): Record<string, string> | null {
  if (!message.startsWith(CONTEXT_PREFIX)) return null;
  try {
    const obj = JSON.parse(message.slice(CONTEXT_PREFIX.length));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj).slice(0, 32)) {
      if (k.length > 64) continue;
      if (v === null || v === undefined) continue;
      out[k] = String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 256);
    }
    return out;
  } catch {
    return null;
  }
}
