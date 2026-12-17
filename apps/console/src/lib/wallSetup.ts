// The wall setup puzzle: moving machines (each a stack of screens) around a wall's grid. Pure functions over the
// draft, `"c:r"` → output, so the page stays simple and the rules are tested on their own.

export type Draft = Record<string, string>;
export type Machine = { node: string; code: string; hue: number; outputs: { output: string; connector: string }[] };
export type Cell = { c: number; r: number };

export const pos = (c: number, r: number) => `${c}:${r}`;
export const parsePos = (p: string): Cell => {
  const [c, r] = p.split(':').map(Number) as [number, number];
  return { c, r };
};

/** Where each of a machine's screens is, if placed. */
export function placedOf(draft: Draft, m: Machine): Map<string, Cell> {
  const outs = new Set(m.outputs.map((o) => o.output));
  const out = new Map<string, Cell>();
  for (const [p, o] of Object.entries(draft)) if (outs.has(o)) out.set(o, parsePos(p));
  return out;
}

export function machineOf(machines: Machine[], output: string): Machine | undefined {
  return machines.find((m) => m.outputs.some((o) => o.output === output));
}

/** Placed machines whose screens are all on the wall; the others are still to place. */
export function isPlaced(draft: Draft, m: Machine) {
  return placedOf(draft, m).size === m.outputs.length;
}

/**
 * Moves a machine so that its screen `grabbed` (default its first) lands on `target`. The machine keeps its shape: as
 * placed, or stacked top to bottom when it was not (fully) placed. Screens of other machines in the way go to the
 * cells this machine leaves, so dropping a machine on another of the same shape swaps them; any that cannot are
 * left unplaced. Returns null when the machine would not fit in the grid.
 */
export function moveMachine(draft: Draft, m: Machine, grabbed: string | null, target: Cell, cols: number, rows: number): Draft | null {
  const current = placedOf(draft, m);
  const anchor = grabbed ?? m.outputs[0]!.output;
  const whole = current.size === m.outputs.length;
  const anchorIdx = Math.max(0, m.outputs.findIndex((o) => o.output === anchor));
  const targets = m.outputs.map((o, k) => {
    if (whole) {
      const a = current.get(anchor)!;
      const here = current.get(o.output)!;
      return { output: o.output, c: target.c + here.c - a.c, r: target.r + here.r - a.r };
    }
    return { output: o.output, c: target.c, r: target.r + k - anchorIdx };
  });
  if (targets.some((t) => t.c < 1 || t.r < 1 || t.c > cols || t.r > rows)) return null;

  const next: Draft = { ...draft };
  for (const o of m.outputs) for (const [p, out] of Object.entries(next)) if (out === o.output) delete next[p];
  const displaced: { output: string; from: string | null }[] = [];
  for (const t of targets) {
    const p = pos(t.c, t.r);
    const was = current.get(t.output);
    if (next[p]) displaced.push({ output: next[p]!, from: was ? pos(was.c, was.r) : null });
    next[p] = t.output;
  }
  // what was in the way goes where this machine came from, cell for cell
  for (const d of displaced) if (d.from && !next[d.from]) next[d.from] = d.output;
  return next;
}

/** Swaps the order of a machine's screens within the cells it has: top becomes bottom. */
export function flipMachine(draft: Draft, m: Machine): Draft {
  const placed = [...placedOf(draft, m).entries()].sort((a, b) => a[1].r - b[1].r || a[1].c - b[1].c);
  const next = { ...draft };
  const outs = placed.map(([o]) => o).reverse();
  placed.forEach(([, cell], i) => (next[pos(cell.c, cell.r)] = outs[i]!));
  return next;
}

export function unplaceMachine(draft: Draft, m: Machine): Draft {
  const outs = new Set(m.outputs.map((o) => o.output));
  return Object.fromEntries(Object.entries(draft).filter(([, o]) => !outs.has(o)));
}

/** Puts every machine not yet placed in the first free stack of cells, column by column: a starting guess. */
export function placeRest(draft: Draft, machines: Machine[], cols: number, rows: number): Draft {
  let next = { ...draft };
  for (const m of machines) {
    if (placedOf(next, m).size) continue;
    let done = false;
    for (let c = 1; c <= cols && !done; c++)
      for (let r = 1; r + m.outputs.length - 1 <= rows && !done; r++) {
        if (m.outputs.every((_, k) => !next[pos(c, r + k)])) {
          next = moveMachine(next, m, null, { c, r }, cols, rows) ?? next;
          done = true;
        }
      }
  }
  return next;
}
