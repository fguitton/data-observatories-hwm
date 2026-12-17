import dgram from 'node:dgram';

const MAC = /^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/i;

/** Parses "aa:bb:cc:dd:ee:ff" or "aa-bb-cc-dd-ee-ff" (one separator throughout). */
export function parseMac(mac: string): Uint8Array {
  const trimmed = mac.trim();
  if (!MAC.test(trimmed)) throw new RangeError(`invalid MAC address "${mac}"`);
  return Uint8Array.from(trimmed.split(/[:-]/), (b) => parseInt(b, 16));
}

export function formatMac(bytes: ArrayLike<number>): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(':');
}

/** 6 x 0xFF followed by the MAC 16 times (102 bytes). */
export function buildMagicPacket(mac: string): Uint8Array {
  const bytes = parseMac(mac);
  const out = new Uint8Array(102).fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) out.set(bytes, 6 + i * 6);
  return out;
}

/** Returns the MAC a magic packet wakes, or null if `packet` is not one. */
export function parseMagicPacket(packet: Uint8Array): string | null {
  if (packet.length < 102) return null;
  for (let i = 0; i < 6; i++) if (packet[i] !== 0xff) return null;
  const mac = packet.subarray(6, 12);
  for (let i = 1; i < 16; i++) {
    for (let j = 0; j < 6; j++) if (packet[6 + i * 6 + j] !== mac[j]) return null;
  }
  return formatMac(mac);
}

/** Sends a magic packet over UDP broadcast (default 255.255.255.255:9, 3 times). */
export async function sendWakeOnLan(
  mac: string,
  opts: { address?: string; port?: number; repeat?: number } = {},
): Promise<void> {
  const packet = buildMagicPacket(mac);
  const address = opts.address ?? '255.255.255.255';
  const port = opts.port ?? 9;
  const repeat = opts.repeat ?? 3;
  const socket = dgram.createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(() => {
        socket.removeListener('error', reject);
        resolve();
      });
    });
    socket.setBroadcast(true);
    for (let i = 0; i < repeat; i++) {
      await new Promise<void>((resolve, reject) =>
        socket.send(packet, port, address, (err) => (err ? reject(err) : resolve())),
      );
    }
  } finally {
    socket.close();
  }
}
