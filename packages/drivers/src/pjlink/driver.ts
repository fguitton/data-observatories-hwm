import { createHash } from 'node:crypto';
import { DriverError } from '../errors';
import { normaliseInputName, reportedInputName } from '../inputs';
import { withLock } from '../net/lock';
import { type StreamReader, withTcp } from '../net/tcp';
import { DEFAULT_TIMEOUT_MS, type PanelConfig, type PanelDriver, type PanelPower, type PanelStatus } from '../types';
import { PJLINK_INPUT_CODE, pjlinkInputCode, pjlinkInputName } from './inputs';

export const PJLINK_DEFAULT_PORT = 4352;

const MAX_LINE = 256;

/** Splits a byte stream into CR-terminated lines (a trailing LF is tolerated). */
export class LineReader implements StreamReader<string> {
  private decoder = new TextDecoder();
  private buf = '';
  private lines: string[] = [];

  push(chunk: Uint8Array): void {
    this.buf += this.decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = this.buf.indexOf('\r')) >= 0) {
      this.lines.push(this.buf.slice(0, i).replace(/^\n/, ''));
      this.buf = this.buf.slice(i + 1);
    }
    if (this.buf.length > MAX_LINE) throw new DriverError('protocol', 'PJLink: line too long');
  }

  next(): string | undefined {
    return this.lines.shift();
  }
}

/** PJLink class 1 error digits from ERST, in order. */
const ERST_FIELDS = ['fan', 'lamp', 'temperature', 'cover_open', 'filter', 'other'];

const POWR: Record<string, PanelPower> = { '0': 'off', '1': 'on', '2': 'cooling', '3': 'warming' };

export function pjlinkDigest(random: string, password: string): string {
  return createHash('md5').update(random + password).digest('hex');
}

/** Maps PJLink ERRn replies to driver errors. */
export function pjlinkError(cmd: string, value: string): DriverError | null {
  switch (value) {
    case 'ERR1':
      return new DriverError('unsupported', `PJLink ${cmd}: undefined command (ERR1)`);
    case 'ERR2':
      return new DriverError('nak', `PJLink ${cmd}: out of parameter (ERR2)`);
    case 'ERR3':
      return new DriverError('nak', `PJLink ${cmd}: unavailable time (ERR3)`);
    case 'ERR4':
      return new DriverError('protocol', `PJLink ${cmd}: projector/display failure (ERR4)`);
    default:
      return null;
  }
}

/** PJLink class 1. One connection per operation, serialised per host:port. No reboot (review J3). */
export class PjlinkDriver implements PanelDriver {
  readonly protocol = 'pjlink' as const;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly password: string | null;
  private readonly inputs: string[] | undefined;
  private closed = false;

  constructor(cfg: PanelConfig) {
    this.host = cfg.host;
    this.port = cfg.port ?? PJLINK_DEFAULT_PORT;
    this.timeoutMs = cfg.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    this.password = cfg.password ?? null;
    this.inputs = cfg.inputs;
  }

  async status(): Promise<PanelStatus> {
    return this.session(async (send) => {
      const powr = await send('POWR', '?');
      const power = POWR[powr];
      if (!power) throw new DriverError('protocol', `PJLink POWR: unexpected value "${powr}"`);
      let input: string | null = null;
      try {
        const inpt = await send('INPT', '?');
        if (!PJLINK_INPUT_CODE.test(inpt)) throw new DriverError('protocol', `PJLink INPT: unexpected value "${inpt}"`);
        input = reportedInputName(inpt, pjlinkInputName(inpt), this.inputs, pjlinkInputCode);
      } catch (err) {
        // ERR3: no input while off or in transition.
        if (!(err instanceof DriverError && err.code === 'nak')) throw err;
      }
      const erst = await send('ERST', '?');
      if (!/^[0-2]{6}$/.test(erst)) throw new DriverError('protocol', `PJLink ERST: unexpected value "${erst}"`);
      const errors: string[] = [];
      ERST_FIELDS.forEach((field, i) => {
        if (erst[i] === '1') errors.push(`${field}:warning`);
        if (erst[i] === '2') errors.push(`${field}:error`);
      });
      return { power, input, temp_c: null, errors };
    });
  }

  async setPower(power: 'on' | 'off'): Promise<void> {
    await this.session(async (send) => expectOk('POWR', await send('POWR', power === 'on' ? '1' : '0')));
  }

  async setInput(input: string): Promise<void> {
    if (this.inputs && !this.inputs.some((n) => normaliseInputName(n) === normaliseInputName(input))) {
      throw new DriverError('unsupported', `PJLink: input "${input}" is not one of ${this.inputs.join(', ')}`);
    }
    const code = pjlinkInputCode(input);
    if (code === null) throw new DriverError('unsupported', `PJLink: unknown input "${input}"`);
    await this.session(async (send) => expectOk('INPT', await send('INPT', code)));
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private session<T>(fn: (send: (cmd: string, param: string) => Promise<string>) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new DriverError('unreachable', 'PJLink: driver closed'));
    return withLock(`${this.host}:${this.port}`, () =>
      withTcp(this.host, this.port, this.timeoutMs, async (link) => {
        const reader = new LineReader();
        const greeting = await link.read(reader, this.timeoutMs, 'PJLink greeting');
        let prefix = '';
        if (greeting === 'PJLINK ERRA') throw new DriverError('auth', 'PJLink: authentication error');
        else if (greeting === 'PJLINK 0') prefix = '';
        else {
          const m = /^PJLINK 1 ([0-9A-Za-z]{1,32})$/.exec(greeting);
          if (!m) throw new DriverError('protocol', `PJLink: unexpected greeting "${greeting}"`);
          if (this.password === null) throw new DriverError('auth', 'PJLink: projector requires a password, none configured');
          prefix = pjlinkDigest(m[1]!, this.password);
        }
        return fn(async (cmd, param) => {
          // The digest goes on the first command of the connection only.
          link.write(`${prefix}%1${cmd} ${param}\r`);
          prefix = '';
          const line = await link.read(reader, this.timeoutMs, `PJLink ${cmd}`);
          if (line === 'PJLINK ERRA') throw new DriverError('auth', 'PJLink: authentication failed (wrong password)');
          const m = /^%1([A-Z0-9]{4})=(.*)$/.exec(line);
          if (!m) throw new DriverError('protocol', `PJLink ${cmd}: malformed reply "${line}"`);
          if (m[1] !== cmd) throw new DriverError('protocol', `PJLink ${cmd}: reply is for ${m[1]}`);
          const value = m[2]!;
          const err = pjlinkError(cmd, value);
          if (err) throw err;
          return value;
        });
      }),
    );
  }
}

function expectOk(cmd: string, value: string): void {
  if (value !== 'OK') throw new DriverError('protocol', `PJLink ${cmd}: expected OK, got "${value}"`);
}
