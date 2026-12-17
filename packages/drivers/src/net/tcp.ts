import net from 'node:net';
import { DriverError } from '../errors';

/** A streaming decoder: bytes go in with push(), decoded items come out of next(). */
export interface StreamReader<T> {
  push(chunk: Uint8Array): void;
  next(): T | undefined;
}

export function openTcp(host: string, port: number, timeoutMs: number): Promise<TcpLink> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const fail = (err: DriverError) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const onError = (err: Error) => fail(new DriverError('unreachable', `${host}:${port}: ${err.message}`));
    const timer = setTimeout(
      () => fail(new DriverError('unreachable', `${host}:${port}: connect timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    socket.once('error', onError);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeListener('error', onError);
      resolve(new TcpLink(socket, `${host}:${port}`));
    });
  });
}

export class TcpLink {
  private chunks: Uint8Array[] = [];
  private wake: (() => void) | null = null;
  private failure: DriverError | null = null;

  constructor(
    private socket: net.Socket,
    private label: string,
  ) {
    socket.on('data', (chunk: Uint8Array) => {
      this.chunks.push(chunk);
      this.wake?.();
    });
    socket.on('error', (err) => {
      this.failure ??= new DriverError('unreachable', `${label}: ${err.message}`);
      this.wake?.();
    });
    socket.on('close', () => {
      this.failure ??= new DriverError('protocol', `${label}: connection closed by peer`);
      this.wake?.();
    });
  }

  write(data: Uint8Array | string): void {
    this.socket.write(data);
  }

  /** Feeds received bytes to `reader` until it yields an item or `timeoutMs` passes. */
  async read<T>(reader: StreamReader<T>, timeoutMs: number, what: string): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let item = reader.next();
      while (item === undefined && this.chunks.length > 0) {
        reader.push(this.chunks.shift()!);
        item = reader.next();
      }
      if (item !== undefined) return item;
      if (this.failure) throw this.failure;
      const left = deadline - Date.now();
      if (left <= 0) throw new DriverError('timeout', `${this.label}: ${what}: no reply within ${timeoutMs} ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Opens a connection, runs `fn` on it and always closes it. */
export async function withTcp<T>(
  host: string,
  port: number,
  timeoutMs: number,
  fn: (link: TcpLink) => Promise<T>,
): Promise<T> {
  const link = await openTcp(host, port, timeoutMs);
  try {
    return await fn(link);
  } finally {
    link.close();
  }
}
