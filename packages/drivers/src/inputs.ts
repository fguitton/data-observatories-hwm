/** Normalises an input name for lookup: "DisplayPort 1", "displayport_1" and "DISPLAYPORT-1" are equal. */
export function normaliseInputName(name: string): string {
  return name.toLowerCase().replace(/[\s_-]+/g, '');
}

/** Picks the name to report for a code: a configured name that maps to it if any, else the canonical one. */
export function reportedInputName(
  code: number | string,
  canonical: string,
  configured: string[] | undefined,
  toCode: (name: string) => number | string | null,
): string {
  for (const name of configured ?? []) if (toCode(name) === code) return name;
  return canonical;
}
