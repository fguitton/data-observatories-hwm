import dgram from 'node:dgram';
import { parseMagicPacket } from '../wol';

export type WolListener = { port: number; received: string[]; close(): Promise<void> };

/** UDP listener on 127.0.0.1 recording the MAC of every magic packet it receives. */
export async function startWolListener(): Promise<WolListener> {
  const received: string[] = [];
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg: Uint8Array) => {
    const mac = parseMagicPacket(msg);
    if (mac) received.push(mac);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', () => resolve());
  });
  return {
    port: socket.address().port,
    received,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
