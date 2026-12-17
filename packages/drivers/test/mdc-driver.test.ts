import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DriverError, MdcDriver, createPanelDriver, sim } from '../src/index';

let s: sim.MdcSimulator;

beforeEach(async () => {
  s = await sim.startMdcSimulator({
    panels: [
      { id: 1, power: 'on', input: 'HDMI1', temp_c: 41 },
      { id: 2, power: 'off', input: 'DisplayPort 1', temp_c: 38 },
    ],
  });
});
afterEach(() => s.close());

const driver = (id: number, extra: object = {}) =>
  createPanelDriver({ protocol: 'mdc', host: '127.0.0.1', port: s.port, mdc_id: id, timeout_ms: 300, ...extra });

async function expectDriverError(p: Promise<unknown>, code: DriverError['code']): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DriverError);
  expect((err as DriverError).code).toBe(code);
}

describe('MDC driver against the simulator', () => {
  test('addresses two chained displays by id', async () => {
    const a = driver(1);
    const b = driver(2);
    expect(await a.status()).toEqual({ power: 'on', input: 'HDMI1', temp_c: 41, errors: [] });
    expect(await b.status()).toEqual({ power: 'off', input: 'DisplayPort 1', temp_c: 38, errors: [] });

    await b.setPower('on');
    expect(s.panel(2).power).toBe('on');
    expect(s.panel(1).power).toBe('on');
    await a.setPower('off');
    expect(s.panel(1).power).toBe('off');
    expect(s.panel(2).power).toBe('on');
    expect(s.calls).toContain('2 11 01');
    expect(s.calls).toContain('1 11 00');
  });

  test('concurrent commands to one chain are serialised and all succeed', async () => {
    const a = driver(1);
    const b = driver(2);
    const results = await Promise.all([a.status(), b.status(), a.setInput('HDMI2'), b.setInput('DVI'), a.status()]);
    expect(results[4]).toMatchObject({ input: 'HDMI2' });
    expect(s.panel(2).input).toBe('DVI');
  });

  test('sets the input by name and reports a remote-control change', async () => {
    const a = driver(1);
    await a.setInput('DisplayPort');
    expect(s.panel(1).input).toBe('DisplayPort 1');
    s.panel(1).input = 'HDMI2'; // someone pressed the remote
    expect((await a.status()).input).toBe('HDMI2');
  });

  test('reports the configured input name for a code', async () => {
    const a = driver(2, { inputs: ['DP1', 'HDMI1'] });
    expect((await a.status()).input).toBe('DP1');
  });

  test('refuses inputs not in the model list or unknown', async () => {
    await expectDriverError(driver(1, { inputs: ['HDMI1'] }).setInput('DVI'), 'unsupported');
    await expectDriverError(driver(1).setInput('SCART'), 'unsupported');
  });

  test('reports display errors from 0x0D', async () => {
    s.panel(1).errors.fan = true;
    expect((await driver(1).status()).errors).toEqual(['fan']);
  });

  test('a NAK from the panel becomes DriverError nak', async () => {
    await expectDriverError(driver(1).setInput('0x99'), 'nak');
  });

  test('times out when replies are dropped', async () => {
    s.state.faults.dropReplies = true;
    const start = Date.now();
    await expectDriverError(driver(1).status(), 'timeout');
    expect(Date.now() - start).toBeLessThan(1500);
  });

  test('times out for an id nobody answers to', async () => {
    await expectDriverError(driver(9).status(), 'timeout');
  });

  test('a corrupt checksum is a protocol error', async () => {
    s.state.faults.corruptChecksum = true;
    await expectDriverError(driver(1).status(), 'protocol');
  });

  test('replies split into single bytes are reassembled', async () => {
    s.state.faults.splitWrites = true;
    expect(await driver(2, { timeout_ms: 2000 }).status()).toMatchObject({ power: 'off', temp_c: 38 });
  });

  test('unreachable host', async () => {
    const port = s.port;
    await s.close();
    await expectDriverError(
      createPanelDriver({ protocol: 'mdc', host: '127.0.0.1', port, mdc_id: 1, timeout_ms: 300 }).status(),
      'unreachable',
    );
    s = await sim.startMdcSimulator({ panels: [] });
  });

  test('volume is validated 0-100', async () => {
    const a = driver(1) as MdcDriver;
    await a.setVolume(55);
    expect(s.panel(1).volume).toBe(55);
    await expect(a.setVolume(101)).rejects.toThrow(RangeError);
    await expect(a.setVolume(-1)).rejects.toThrow(RangeError);
    await expect(a.setVolume(300)).rejects.toThrow(RangeError);
  });

  test('closed driver refuses calls', async () => {
    const a = driver(1);
    await a.close();
    await expectDriverError(a.status(), 'unreachable');
  });
});

test('nec and lg are pending Q28', () => {
  for (const protocol of ['nec', 'lg'] as const) {
    try {
      createPanelDriver({ protocol, host: '127.0.0.1' });
      throw new Error('expected unsupported');
    } catch (err) {
      expect((err as DriverError).code).toBe('unsupported');
      expect((err as DriverError).message).toBe('driver pending Q28 (panel models)');
    }
  }
});
