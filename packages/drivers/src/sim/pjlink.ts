import { randomBytes } from 'node:crypto';
import type net from 'node:net';
import { LineReader, pjlinkDigest } from '../pjlink/driver';
import { PJLINK_INPUT_CODE, pjlinkInputCode } from '../pjlink/inputs';
import { listenTcp } from './tcp';

export type PjlinkSimState = {
  power: 'off' | 'on' | 'warming' | 'cooling';
  /** PJLink code ("31") or name ("HDMI1"). */
  input: string;
  /** Codes the projector has. */
  inputs: string[];
  /** ERST digits: fan, lamp, temperature, cover, filter, other (0 ok, 1 warning, 2 error). */
  erst: string;
  password: string | null;
  warm_ms: number;
  cool_ms: number;
  faults: { dropReplies?: boolean };
};

export type PjlinkSimulator = { port: number; state: PjlinkSimState; calls: string[]; close(): Promise<void> };

export type PjlinkSimOptions = {
  password?: string;
  power?: 'off' | 'on';
  input?: string;
  inputs?: string[];
  warm_ms?: number;
  cool_ms?: number;
};

export async function startPjlinkSimulator(opts: PjlinkSimOptions = {}): Promise<PjlinkSimulator> {
  const state: PjlinkSimState = {
    power: opts.power ?? 'off',
    input: opts.input ?? '31',
    inputs: opts.inputs ?? ['11', '21', '31', '32', '51'],
    erst: '000000',
    password: opts.password ?? null,
    warm_ms: opts.warm_ms ?? 0,
    cool_ms: opts.cool_ms ?? opts.warm_ms ?? 0,
    faults: {},
  };
  const calls: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const transition = (via: 'warming' | 'cooling', to: 'on' | 'off', ms: number) => {
    if (ms <= 0) return void (state.power = to);
    state.power = via;
    const t = setTimeout(() => {
      timers.delete(t);
      if (state.power === via) state.power = to;
    }, ms);
    timers.add(t);
  };

  const handle = (cmd: string, param: string): string => {
    switch (cmd) {
      case 'POWR':
        if (param === '?') return { off: '0', on: '1', cooling: '2', warming: '3' }[state.power];
        if (param !== '0' && param !== '1') return 'ERR2';
        if (state.power === 'warming' || state.power === 'cooling') return 'ERR3';
        if (param === '1' && state.power === 'off') transition('warming', 'on', state.warm_ms);
        if (param === '0' && state.power === 'on') transition('cooling', 'off', state.cool_ms);
        return 'OK';
      case 'INPT': {
        if (state.power !== 'on') return 'ERR3';
        if (param === '?') return pjlinkInputCode(state.input) ?? 'ERR4';
        if (!PJLINK_INPUT_CODE.test(param) || !state.inputs.includes(param)) return 'ERR2';
        state.input = param;
        return 'OK';
      }
      case 'ERST':
        return param === '?' ? state.erst : 'ERR2';
      default:
        return 'ERR1';
    }
  };

  const onSocket = (socket: net.Socket) => {
    const random = randomBytes(4).toString('hex');
    const password = state.password;
    let authed = password === null;
    socket.write(password === null ? 'PJLINK 0\r' : `PJLINK 1 ${random}\r`);
    const reader = new LineReader();
    socket.on('data', (chunk: Uint8Array) => {
      try {
        reader.push(chunk);
      } catch {
        return void socket.destroy();
      }
      for (let line = reader.next(); line !== undefined; line = reader.next()) {
        const m = /^([0-9a-f]{32})?%1([A-Z0-9]{4}) (.*)$/.exec(line);
        if (!authed) {
          if (!m?.[1] || password === null || m[1] !== pjlinkDigest(random, password)) {
            calls.push('AUTH FAIL');
            socket.end('PJLINK ERRA\r');
            return;
          }
          authed = true;
        }
        if (!m) {
          calls.push(`? ${line}`);
          continue;
        }
        calls.push(`${m[2]} ${m[3]}`);
        const value = handle(m[2]!, m[3]!);
        if (!state.faults.dropReplies) socket.write(`%1${m[2]}=${value}\r`);
      }
    });
  };

  const server = await listenTcp(onSocket);
  return {
    port: server.port,
    state,
    calls,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      await server.close();
    },
  };
}
