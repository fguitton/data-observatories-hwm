import { expect, test } from 'bun:test';
import { buildMagicPacket, parseMac, sendWakeOnLan, sim } from '../src/index';

test('magic packet is 6 x 0xFF then the MAC 16 times', () => {
  const p = buildMagicPacket('01:23:45:67:89:AB');
  expect(p.length).toBe(102);
  expect(Array.from(p.subarray(0, 6))).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  for (let i = 0; i < 16; i++) {
    expect(Array.from(p.subarray(6 + i * 6, 12 + i * 6))).toEqual([0x01, 0x23, 0x45, 0x67, 0x89, 0xab]);
  }
  expect(buildMagicPacket('01-23-45-67-89-ab')).toEqual(p);
});

test('rejects malformed MACs', () => {
  for (const bad of ['01:23:45:67:89', '01:23:45:67:89:ag', '01:23-45:67:89:ab', '0123456789ab', '']) {
    expect(() => parseMac(bad)).toThrow(RangeError);
  }
});

test('delivers packets to the listener', async () => {
  const l = await sim.startWolListener();
  try {
    await sendWakeOnLan('aa-bb-cc-dd-ee-ff', { address: '127.0.0.1', port: l.port });
    await sendWakeOnLan('01:02:03:04:05:06', { address: '127.0.0.1', port: l.port, repeat: 1 });
    for (let i = 0; i < 50 && l.received.length < 4; i++) await Bun.sleep(10);
    expect(l.received).toEqual(['aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff', '01:02:03:04:05:06']);
  } finally {
    await l.close();
  }
});
