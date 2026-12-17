import { DriverError } from '../errors';
import { normaliseInputName, reportedInputName } from '../inputs';
import { withLock } from '../net/lock';
import { type TcpLink, withTcp } from '../net/tcp';
import { DEFAULT_TIMEOUT_MS, type PanelConfig, type PanelDriver, type PanelPower, type PanelStatus } from '../types';
import { MDC_CMD, MdcFrameParser, buildMdcFrame, checkMdcReply, hex } from './frame';
import { mdcInputCode, mdcInputName } from './inputs';

export const MDC_DEFAULT_PORT = 1515;
export const MDC_DEFAULT_ID = 1;

/**
 * Samsung MDC over TCP. One connection per operation; operations on the same host:port are serialised,
 * so panels daisy-chained behind one address (different `mdc_id`) never interleave frames.
 */
export class MdcDriver implements PanelDriver {
  readonly protocol = 'mdc' as const;
  readonly id: number;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly inputs: string[] | undefined;
  private closed = false;

  constructor(cfg: PanelConfig) {
    const id = cfg.mdc_id ?? MDC_DEFAULT_ID;
    if (!Number.isInteger(id) || id < 0 || id > 0xfd) throw new RangeError(`mdc_id must be 0-253 (0xFE is broadcast), got ${id}`);
    this.id = id;
    this.host = cfg.host;
    this.port = cfg.port ?? MDC_DEFAULT_PORT;
    this.timeoutMs = cfg.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    this.inputs = cfg.inputs;
  }

  async status(): Promise<PanelStatus> {
    return this.session(async (send) => {
      const power = await send(MDC_CMD.power);
      const input = await send(MDC_CMD.input).catch(nakToNull);
      // 0x0D display status: lamp, temperature, brightness sensor, no sync, current temp (°C), fan.
      const display = await send(MDC_CMD.displayStatus).catch(nakToNull);
      const errors: string[] = [];
      let temp_c: number | null = null;
      if (display && display.length >= 6) {
        if (display[0]) errors.push('lamp');
        if (display[1]) errors.push('temperature');
        if (display[2]) errors.push('brightness_sensor');
        if (display[5]) errors.push('fan');
        temp_c = display[4]!;
      }
      return {
        power: mdcPower(power[0]),
        input: input && input[0] !== undefined ? this.inputName(input[0]) : null,
        temp_c,
        errors,
      };
    });
  }

  async setPower(power: 'on' | 'off'): Promise<void> {
    await this.session((send) => send(MDC_CMD.power, [power === 'on' ? 1 : 0]));
  }

  async setInput(input: string): Promise<void> {
    if (this.inputs && !this.inputs.some((n) => normaliseInputName(n) === normaliseInputName(input))) {
      throw new DriverError('unsupported', `MDC: input "${input}" is not one of ${this.inputs.join(', ')}`);
    }
    const code = mdcInputCode(input);
    if (code === null) throw new DriverError('unsupported', `MDC: unknown input "${input}"`);
    await this.session((send) => send(MDC_CMD.input, [code]));
  }

  /** Volume 0-100 (review M3: validated, never wrapped into a byte). */
  async setVolume(volume: number): Promise<void> {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw new RangeError(`MDC volume must be 0-100, got ${volume}`);
    await this.session((send) => send(MDC_CMD.volume, [volume]));
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private inputName(code: number): string {
    return reportedInputName(code, mdcInputName(code), this.inputs, mdcInputCode);
  }

  private session<T>(fn: (send: (cmd: number, data?: number[]) => Promise<Uint8Array>) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new DriverError('unreachable', 'MDC: driver closed'));
    return withLock(`${this.host}:${this.port}`, () =>
      withTcp(this.host, this.port, this.timeoutMs, (link) => {
        const parser = new MdcFrameParser('reply');
        return fn((cmd, data) => this.exchange(link, parser, cmd, data ?? []));
      }),
    );
  }

  private async exchange(link: TcpLink, parser: MdcFrameParser, cmd: number, data: number[]): Promise<Uint8Array> {
    link.write(buildMdcFrame(cmd, this.id, data));
    const item = await link.read(parser, this.timeoutMs, `MDC command 0x${hex(cmd)} to id ${this.id}`);
    return checkMdcReply(item, this.id, cmd);
  }
}

function mdcPower(value: number | undefined): PanelPower {
  if (value === 0) return 'off';
  if (value === 1) return 'on';
  return 'unknown';
}

function nakToNull(err: unknown): null {
  if (err instanceof DriverError && err.code === 'nak') return null;
  throw err;
}
