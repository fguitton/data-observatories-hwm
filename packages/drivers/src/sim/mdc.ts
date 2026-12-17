import type net from 'node:net';
import { MDC_CMD, MdcFrameParser, buildMdcReply, hex } from '../mdc/frame';
import { mdcInputCode, mdcInputName } from '../mdc/inputs';
import { listenTcp, sleep } from './tcp';

export type MdcSimPanel = {
  id: number;
  power: 'on' | 'off';
  /** Input name as in models.yaml, e.g. "HDMI1"; anything mdcInputCode() accepts. */
  input: string;
  temp_c: number;
  volume: number;
  errors: { lamp?: boolean; temperature?: boolean; brightness_sensor?: boolean; fan?: boolean };
};

export type MdcSimFaults = { dropReplies?: boolean; corruptChecksum?: boolean; splitWrites?: boolean };

export type MdcSimState = { panels: Record<number, MdcSimPanel>; faults: MdcSimFaults };

export type MdcSimulator = {
  port: number;
  state: MdcSimState;
  calls: string[];
  panel(id: number): MdcSimPanel;
  close(): Promise<void>;
};

export type MdcSimOptions = {
  panels: { id: number; power?: 'on' | 'off'; input?: string; temp_c?: number; volume?: number }[];
};

/** One TCP port answering for several display IDs, like a daisy chain behind one LAN-connected panel. */
export async function startMdcSimulator(opts: MdcSimOptions): Promise<MdcSimulator> {
  const state: MdcSimState = { panels: {}, faults: {} };
  for (const p of opts.panels) {
    state.panels[p.id] = {
      id: p.id,
      power: p.power ?? 'off',
      input: p.input ?? 'HDMI1',
      temp_c: p.temp_c ?? 35,
      volume: p.volume ?? 20,
      errors: {},
    };
  }
  const calls: string[] = [];

  const reply = (id: number, cmd: number, data: Uint8Array): Uint8Array | null => {
    const panel = state.panels[id];
    if (!panel) return null; // no such display on the chain: silence
    const ack = (values: number[]) => buildMdcReply(id, true, cmd, values);
    const nak = () => buildMdcReply(id, false, cmd, [0x01]);
    switch (cmd) {
      case MDC_CMD.power:
        if (data.length === 0) return ack([panel.power === 'on' ? 1 : 0]);
        if (data[0] !== 0 && data[0] !== 1) return nak();
        panel.power = data[0] === 1 ? 'on' : 'off';
        return ack([data[0]]);
      case MDC_CMD.input: {
        if (data.length === 0) {
          const code = mdcInputCode(panel.input);
          return code === null ? nak() : ack([code]);
        }
        const name = mdcInputName(data[0]!);
        if (name.startsWith('0x')) return nak();
        panel.input = name;
        return ack([data[0]!]);
      }
      case MDC_CMD.volume:
        if (data.length === 0) return ack([panel.volume]);
        if (data[0]! > 100) return nak();
        panel.volume = data[0]!;
        return ack([panel.volume]);
      case MDC_CMD.displayStatus: {
        const e = panel.errors;
        return ack([e.lamp ? 1 : 0, e.temperature ? 1 : 0, e.brightness_sensor ? 1 : 0, 0, panel.temp_c, e.fan ? 1 : 0]);
      }
      default:
        return nak();
    }
  };

  const onSocket = (socket: net.Socket) => {
    const parser = new MdcFrameParser('command');
    let queue = Promise.resolve();
    socket.on('data', (chunk: Uint8Array) => {
      parser.push(chunk);
      for (const item of parser.drain()) {
        if (!item.ok) continue;
        const { type, id, data } = item.frame;
        calls.push(`${id} ${hex(type)}${data.length ? ` ${Array.from(data, hex).join(' ')}` : ''}`);
        const out = reply(id, type, data);
        if (!out || state.faults.dropReplies) continue;
        if (state.faults.corruptChecksum) out[out.length - 1]! ^= 0xff;
        const split = state.faults.splitWrites;
        queue = queue.then(async () => {
          if (!split) return void socket.write(out);
          for (const byte of out) {
            if (socket.destroyed) return;
            socket.write(Uint8Array.of(byte));
            await sleep(1);
          }
        });
      }
    });
  };

  const server = await listenTcp(onSocket);
  return {
    port: server.port,
    state,
    calls,
    panel(id) {
      const p = state.panels[id];
      if (!p) throw new Error(`no simulated panel with id ${id}`);
      return p;
    },
    close: server.close,
  };
}
