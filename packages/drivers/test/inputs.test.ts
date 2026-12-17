import { expect, test } from 'bun:test';
import { mdcInputCode, mdcInputName, pjlinkInputCode, pjlinkInputName } from '../src/index';

test('MDC input names map to codes and back', () => {
  expect(mdcInputCode('HDMI1')).toBe(0x21);
  expect(mdcInputCode('hdmi 2')).toBe(0x23);
  expect(mdcInputCode('DisplayPort')).toBe(0x25);
  expect(mdcInputCode('DisplayPort 1')).toBe(0x25);
  expect(mdcInputCode('DVI')).toBe(0x18);
  expect(mdcInputCode('PC')).toBe(0x14);
  expect(mdcInputCode('0x25')).toBe(0x25);
  expect(mdcInputCode('SCART')).toBeNull();
  expect(mdcInputName(0x25)).toBe('DisplayPort 1');
  expect(mdcInputName(0x21)).toBe('HDMI1');
  expect(mdcInputName(0x99)).toBe('0x99');
});

test('PJLink input names map to codes and back', () => {
  expect(pjlinkInputCode('31')).toBe('31');
  expect(pjlinkInputCode('RGB1')).toBe('11');
  expect(pjlinkInputCode('VIDEO1')).toBe('21');
  expect(pjlinkInputCode('DIGITAL1')).toBe('31');
  expect(pjlinkInputCode('HDMI1')).toBe('31');
  expect(pjlinkInputCode('HDMI2')).toBe('32');
  expect(pjlinkInputCode('DIGITAL2')).toBe('32');
  expect(pjlinkInputCode('NETWORK1')).toBe('51');
  expect(pjlinkInputCode('60')).toBeNull();
  expect(pjlinkInputCode('DisplayPort 1')).toBeNull();
  expect(pjlinkInputName('31')).toBe('DIGITAL1');
  expect(pjlinkInputName('51')).toBe('NETWORK1');
});
