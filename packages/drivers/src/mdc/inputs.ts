import { normaliseInputName } from '../inputs';

/** Samsung MDC input source codes (command 0x14). First name per code is the one reported in status. */
const MDC_INPUTS: [code: number, names: string[]][] = [
  [0x14, ['PC']],
  [0x18, ['DVI']],
  [0x0c, ['AV']],
  [0x08, ['Component']],
  [0x21, ['HDMI1', 'HDMI']],
  [0x22, ['HDMI1_PC']],
  [0x23, ['HDMI2']],
  [0x24, ['HDMI2_PC']],
  [0x31, ['HDMI3']],
  [0x33, ['HDMI4']],
  [0x25, ['DisplayPort 1', 'DisplayPort', 'DP', 'DP1']],
  [0x26, ['DisplayPort 2', 'DP2']],
  [0x60, ['MagicInfo']],
];

const byName = new Map<string, number>();
const byCode = new Map<number, string>();
for (const [code, names] of MDC_INPUTS) {
  byCode.set(code, names[0]!);
  for (const name of names) byName.set(normaliseInputName(name), code);
}

/** Maps a name ("HDMI1", "DisplayPort 1") or a hex code ("0x21") to an MDC input code, or null. */
export function mdcInputCode(name: string): number | null {
  const raw = /^0x([0-9a-f]{1,2})$/i.exec(name.trim());
  if (raw) return parseInt(raw[1]!, 16);
  return byName.get(normaliseInputName(name)) ?? null;
}

/** Canonical name for an MDC input code; unknown codes come back as "0xNN". */
export function mdcInputName(code: number): string {
  return byCode.get(code) ?? `0x${code.toString(16).padStart(2, '0')}`;
}
