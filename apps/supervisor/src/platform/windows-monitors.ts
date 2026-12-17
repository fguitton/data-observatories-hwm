// Stable names for a Windows node's monitors. Windows display numbers (\\.\DISPLAY1, "screen 1") and enumeration
// order can swap between boots, so they are never used as connectors. A monitor is named by where it sits on the
// desktop (Windows keeps the arrangement per set of monitors) and, when its EDID has a serial, by that serial.
// See docs/windows-node.md.

/** One monitor as the host reports it. Bounds are physical pixels on the virtual desktop. */
export type RawMonitor = {
  /** GDI device name, e.g. \\.\DISPLAY1. Unstable: for reports only. */
  device: string;
  x: number;
  y: number;
  width: number;
  height: number;
  primary: boolean;
  /** Device interface path, e.g. \\?\DISPLAY#DEL41B8#5&1a2b3c&0&UID4352#{e6f07b5f-…}, used to find the EDID. */
  path: string | null;
};

/** One entry of WMI root\wmi WmiMonitorID, strings already decoded, with the raw EDID (base64) from the registry when readable. */
export type WmiMonitor = { instance: string; manufacturer: string; product: string; serial: string; name: string; edid?: string | null };

export type Monitor = RawMonitor & {
  /** 1-based row and column in the node's own arrangement, top-left first. */
  row: number;
  col: number;
  edid: WmiMonitor | null;
  /** Every connector name that selects this monitor, upper case: the position name first, then R<r>C<c>, then EDID-… */
  names: string[];
};

/** `DISPLAY\DEL41B8\5&1a2b3c&0&UID4352`, from either a device interface path or a WMI instance name. */
export function pnpKey(s: string): string {
  let k = s.replace(/^\\\\\?\\/, '');
  k = k.replace(/#\{[0-9a-fA-F-]+\}$/, '').replace(/_\d+$/, '');
  return k.replace(/#/g, '\\').toUpperCase();
}

/** Groups positions into bands: two monitors share a band when their centres are less than half the smaller size apart. */
function bands(items: { centre: number; size: number }[]): number[] {
  const order = items.map((_, i) => i).sort((a, b) => items[a]!.centre - items[b]!.centre);
  const band: number[] = Array.from({ length: items.length }, () => 0);
  let current = 0;
  let first = -1;
  for (const i of order) {
    if (first < 0) first = i;
    else if (items[i]!.centre - items[first]!.centre >= Math.min(items[i]!.size, items[first]!.size) / 2) {
      current++;
      first = i;
    }
    band[i] = current + 1;
  }
  return band;
}

const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]+/g, '');

/** An EDID serial that names one panel: not empty, not all zeros, not shared with another monitor on the node. */
function edidName(e: WmiMonitor | null): string | null {
  if (!e) return null;
  const serial = clean(e.serial);
  if (!serial || /^0+$/.test(serial)) return null;
  return `EDID-${clean(e.manufacturer)}${clean(e.product)}-${serial}`;
}

/**
 * Names every monitor from its bounds and EDID; the Windows display number plays no part. A vertical pair is TOP and
 * BOTTOM, a horizontal pair LEFT and RIGHT, a lone monitor MAIN. Every monitor is also R<row>C<col>, and EDID-<maker
 * ><product>-<serial> when its EDID carries a serial no other monitor on the node shares.
 */
export function identifyMonitors(raw: RawMonitor[], edids: WmiMonitor[] = []): Monitor[] {
  const rows = bands(raw.map((m) => ({ centre: m.y + m.height / 2, size: m.height })));
  const cols = bands(raw.map((m) => ({ centre: m.x + m.width / 2, size: m.width })));
  const nRows = Math.max(0, ...rows);
  const nCols = Math.max(0, ...cols);
  const byKey = new Map(edids.map((e) => [pnpKey(e.instance), e]));
  const found = raw.map((m) => (m.path ? (byKey.get(pnpKey(m.path)) ?? null) : null));
  const edidNames = found.map(edidName);
  const out = raw.map((m, i): Monitor => {
    const row = rows[i]!;
    const col = cols[i]!;
    // two monitors in one cell (mirrored, or overlapping) have no position of their own
    const alone = raw.every((_, j) => j === i || rows[j] !== row || cols[j] !== col);
    const names: string[] = [];
    if (alone) {
      if (raw.length === 1) names.push('MAIN');
      else if (raw.length === 2 && nCols === 1) names.push(row === 1 ? 'TOP' : 'BOTTOM');
      else if (raw.length === 2 && nRows === 1) names.push(col === 1 ? 'LEFT' : 'RIGHT');
      names.push(`R${row}C${col}`);
    }
    const e = edidNames[i];
    if (e && edidNames.filter((x) => x === e).length === 1) names.push(e);
    return { ...m, row, col, edid: found[i] ?? null, names };
  });
  return out.sort((a, b) => a.row - b.row || a.col - b.col);
}

/** The monitor a desired-state connector selects (case is ignored), or null when none does. */
export function resolveConnector(monitors: Monitor[], connector: string): Monitor | null {
  const c = connector.toUpperCase();
  const hits = monitors.filter((m) => m.names.includes(c));
  return hits.length === 1 ? hits[0]! : null;
}
