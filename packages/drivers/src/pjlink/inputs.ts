import { normaliseInputName } from '../inputs';

/** PJLink class 1 input types: code = type digit + number digit (1-9). */
const TYPES: [digit: number, name: string][] = [
  [1, 'RGB'],
  [2, 'VIDEO'],
  [3, 'DIGITAL'],
  [4, 'STORAGE'],
  [5, 'NETWORK'],
];

/** Aliases used in models.yaml; HDMIn is PJLink DIGITALn. */
const ALIASES: Record<string, string> = { hdmi1: '31', hdmi2: '32', hdmi3: '33', hdmi4: '34', hdmi: '31' };

export const PJLINK_INPUT_CODE = /^[1-5][1-9]$/;

/** Maps a PJLink code ("31") or a name ("HDMI1", "DIGITAL1", "RGB1") to a code, or null. */
export function pjlinkInputCode(name: string): string | null {
  const trimmed = name.trim();
  if (PJLINK_INPUT_CODE.test(trimmed)) return trimmed;
  const norm = normaliseInputName(trimmed);
  const alias = ALIASES[norm];
  if (alias) return alias;
  for (const [digit, type] of TYPES) {
    const m = new RegExp(`^${type.toLowerCase()}([1-9])$`).exec(norm);
    if (m) return `${digit}${m[1]}`;
  }
  return null;
}

/** Canonical name for a PJLink input code, e.g. "31" -> "DIGITAL1". */
export function pjlinkInputName(code: string): string {
  const type = TYPES.find(([digit]) => String(digit) === code[0]);
  return type && PJLINK_INPUT_CODE.test(code) ? `${type[1]}${code[1]}` : code;
}
