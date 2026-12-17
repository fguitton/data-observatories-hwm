import { describe, expect, test } from 'bun:test';
import { capBytes, MAX_MESSAGE_BYTES, parseContextMarker, RateLimiter, redactMessage, redactUrl } from '../src/redaction';
import { canonicalJson, generateKeys, signDocument, verifyDocument } from '../src/signing';

describe('redaction', () => {
  test('query strings keep only allowlisted keys and lose the fragment', () => {
    expect(redactUrl('https://v.example/wall/?w=obs&c=1&token=abc#frag', ['w', 'c'])).toBe('https://v.example/wall/?w=obs&c=1');
    expect(redactUrl('not a url', [])).toBe('not a url');
  });

  test('secrets in messages are replaced', () => {
    const out = redactMessage(
      'GET https://api.example/x?session=s3cr3t failed; password=hunter2\nAuthorization: Bearer abc.def\n eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2hlcmU',
      [],
    );
    expect(out).not.toContain('s3cr3t');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain('eyJhbGci');
    expect(out).toContain('password=[redacted]');
    expect(out).toContain('https://api.example/x');
  });

  test('long messages are capped on a UTF-8 boundary', () => {
    const out = redactMessage('é'.repeat(MAX_MESSAGE_BYTES), []);
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    expect(out.endsWith('…[truncated]')).toBe(true);
    expect(out).not.toContain('�');
    expect(capBytes('short', 100)).toBe('short');
  });

  test('the rate limiter refills over time and counts drops', () => {
    let t = 0;
    const rl = new RateLimiter(2, () => t);
    expect([rl.take('a'), rl.take('a'), rl.take('a')]).toEqual([true, true, false]);
    expect(rl.take('b')).toBe(true);
    t = 500;
    expect(rl.take('a')).toBe(true);
    expect(rl.dropped).toBe(1);
  });

  test('context markers parse into opaque bounded strings', () => {
    expect(parseContextMarker('[vizzy-context] {"scene":"s1","n":3,"obj":{"a":1},"skip":null}')).toEqual({ scene: 's1', n: '3', obj: '{"a":1}' });
    expect(parseContextMarker('[vizzy-context] [1,2]')).toBeNull();
    expect(parseContextMarker('[vizzy-context] {bad')).toBeNull();
    expect(parseContextMarker('plain log')).toBeNull();
    expect(parseContextMarker(`[vizzy-context] {"k":"${'x'.repeat(1000)}"}`)!.k!.length).toBe(256);
  });
});

describe('signing', () => {
  test('canonical JSON sorts keys at every level', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
  });

  test('a signed document verifies, and any change or another key breaks it', () => {
    const k = generateKeys();
    const doc = signDocument(k.privateKey, { node: 'n', outputs: [{ url: 'https://a.example/' }] });
    expect(verifyDocument(k.publicKey, doc)).toBe(true);
    expect(verifyDocument(k.publicKey, { ...doc, node: 'm' })).toBe(false);
    expect(verifyDocument(generateKeys().publicKey, doc)).toBe(false);
    expect(verifyDocument(k.publicKey, { node: 'n' } as { node: string; signature?: string })).toBe(false);
  });
});
