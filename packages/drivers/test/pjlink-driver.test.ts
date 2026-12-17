import { afterEach, describe, expect, test } from 'bun:test';
import { DriverError, createPanelDriver, sim } from '../src/index';

let s: sim.PjlinkSimulator | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const driver = (port: number, extra: object = {}) =>
  createPanelDriver({ protocol: 'pjlink', host: '127.0.0.1', port, timeout_ms: 300, ...extra });

async function expectDriverError(p: Promise<unknown>, code: DriverError['code']): Promise<DriverError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DriverError);
  expect((err as DriverError).code).toBe(code);
  return err as DriverError;
}

describe('PJLink without a password (PJLINK 0)', () => {
  test('status, power and input', async () => {
    s = await sim.startPjlinkSimulator({ power: 'off' });
    const d = driver(s.port);
    expect(await d.status()).toEqual({ power: 'off', input: null, temp_c: null, errors: [] });
    await d.setPower('on');
    expect(s.state.power).toBe('on');
    await d.setInput('HDMI2');
    expect(s.state.input).toBe('32');
    expect(await d.status()).toEqual({ power: 'on', input: 'DIGITAL2', temp_c: null, errors: [] });
    await d.setInput('11');
    expect(s.state.input).toBe('11');
    expect(s.calls).toContain('POWR 1');
    expect(s.calls).toContain('INPT 32');
  });

  test('reports the configured name and remote-control changes', async () => {
    s = await sim.startPjlinkSimulator({ power: 'on', input: '31' });
    const d = driver(s.port, { inputs: ['HDMI1', 'HDMI2'] });
    expect((await d.status()).input).toBe('HDMI1');
    s.state.input = 'HDMI2';
    expect((await d.status()).input).toBe('HDMI2');
  });

  test('warming and cooling', async () => {
    s = await sim.startPjlinkSimulator({ power: 'off', warm_ms: 150 });
    const d = driver(s.port);
    await d.setPower('on');
    expect((await d.status()).power).toBe('warming');
    // ERR3 while warming
    await expectDriverError(d.setPower('off'), 'nak');
    await Bun.sleep(200);
    expect((await d.status()).power).toBe('on');
    await d.setPower('off');
    expect((await d.status()).power).toBe('cooling');
  });

  test('maps ERST digits to errors', async () => {
    s = await sim.startPjlinkSimulator({ power: 'on' });
    s.state.erst = '120002';
    expect((await driver(s.port).status()).errors).toEqual(['fan:warning', 'lamp:error', 'other:error']);
  });

  test('ERR2 for an input the projector lacks, unsupported for an unknown name', async () => {
    s = await sim.startPjlinkSimulator({ power: 'on', inputs: ['31'] });
    await expectDriverError(driver(s.port).setInput('RGB1'), 'nak');
    await expectDriverError(driver(s.port).setInput('DisplayPort 1'), 'unsupported');
    await expectDriverError(driver(s.port, { inputs: ['HDMI1'] }).setInput('HDMI2'), 'unsupported');
  });

  test('times out when replies are dropped', async () => {
    s = await sim.startPjlinkSimulator({ power: 'on' });
    s.state.faults.dropReplies = true;
    await expectDriverError(driver(s.port).status(), 'timeout');
  });
});

describe('PJLink with a password (PJLINK 1)', () => {
  test('the right password authenticates', async () => {
    s = await sim.startPjlinkSimulator({ password: 's3cret', power: 'on' });
    const d = driver(s.port, { password: 's3cret' });
    expect((await d.status()).power).toBe('on');
    await d.setPower('off');
    expect(s.state.power).toBe('off');
    expect(s.calls).not.toContain('AUTH FAIL');
  });

  test('a wrong password is DriverError auth', async () => {
    s = await sim.startPjlinkSimulator({ password: 's3cret', power: 'on' });
    await expectDriverError(driver(s.port, { password: 'nope' }).status(), 'auth');
    expect(s.calls).toEqual(['AUTH FAIL']);
  });

  test('no configured password is DriverError auth', async () => {
    s = await sim.startPjlinkSimulator({ password: 's3cret' });
    await expectDriverError(driver(s.port).status(), 'auth');
  });
});
