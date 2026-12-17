// The few EDID fields enrolment shows: maker, model name and serial of a monitor. Often missing or repeated across
// panels of one batch, so they are hints for the administrator, never identity.

export type EdidInfo = { make: string | null; model: string | null; serial: string | null };

const text = (b: Uint8Array) => {
  const s = String.fromCharCode(...b).split('\n')[0]!.replace(/[^\x20-\x7e]/g, '').trim();
  return s || null;
};

export function parseEdid(b: Uint8Array): EdidInfo | null {
  if (b.length < 128 || b[0] !== 0 || b[1] !== 0xff || b[7] !== 0) return null;
  const id = (b[8]! << 8) | b[9]!;
  const letter = (v: number) => String.fromCharCode(64 + (v & 0x1f));
  const make = letter(id >> 10) + letter(id >> 5) + letter(id);
  let model: string | null = null;
  let serial: string | null = null;
  for (let off = 54; off <= 108; off += 18) {
    if (b[off] !== 0 || b[off + 1] !== 0) continue; // a timing, not a descriptor
    const tag = b[off + 3];
    if (tag === 0xfc) model = text(b.subarray(off + 5, off + 18));
    if (tag === 0xff) serial = text(b.subarray(off + 5, off + 18));
  }
  const n = (b[12]! | (b[13]! << 8) | (b[14]! << 16) | (b[15]! << 24)) >>> 0;
  return { make: /^[A-Z]{3}$/.test(make) ? make : null, model, serial: serial ?? (n ? String(n) : null) };
}
