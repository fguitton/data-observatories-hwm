/** Observed values older than this are stale and show their age (11-console.md). */
export const STALE_AFTER_S = 60;

const toMs = (t: string | Date | number) => (t instanceof Date ? t.getTime() : typeof t === 'number' ? t : Date.parse(t));

/** Whole seconds between `t` and `now`; never negative (clock skew shows as 0). NaN for an unparseable time. */
export function ageSeconds(t: string | Date | number, now: number = Date.now()): number {
  const ms = toMs(t);
  if (Number.isNaN(ms)) return Number.NaN;
  return Math.max(0, Math.floor((now - ms) / 1000));
}

export function isStale(observedAt: string | null | undefined, now: number = Date.now(), after = STALE_AFTER_S): boolean {
  if (!observedAt) return true;
  const a = ageSeconds(observedAt, now);
  return Number.isNaN(a) || a > after;
}

/** "just now", "42 s ago", "5 min ago", "3 h ago", "2 d ago". */
export function formatAge(seconds: number): string {
  if (Number.isNaN(seconds)) return 'unknown age';
  if (seconds < 2) return 'just now';
  if (seconds < 60) return `${seconds} s ago`;
  const min = Math.floor(seconds / 60);
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export const ago = (t: string | null | undefined, now: number = Date.now()) => (t ? formatAge(ageSeconds(t, now)) : '—');

/** The oldest of several `observed_at` values, so a panel can show one age for what it displays. */
export function oldest(times: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestMs = Infinity;
  for (const t of times) {
    if (!t) continue;
    const ms = Date.parse(t);
    if (!Number.isNaN(ms) && ms < bestMs) {
      bestMs = ms;
      best = t;
    }
  }
  return best;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Local time: "14:52:07" today, "Fri 14:52" within a week, otherwise "3 Dec 14:52" (or with year). */
export function formatTime(t: string | null | undefined, now: Date = new Date(), withSeconds = false): string {
  if (!t) return '—';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return t;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}${withSeconds ? `:${pad(d.getSeconds())}` : ''}`;
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return hm;
  const days = Math.abs(now.getTime() - d.getTime()) / 86_400_000;
  if (days < 6) return `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${hm}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })} ${hm}`;
}

/** Full time for titles and exports: "2026-12-17 14:52:07" (local). */
export function formatFull(t: string | null | undefined): string {
  if (!t) return '';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return t;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '—';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

export const num = (v: number | null | undefined, unit = '', digits = 0) =>
  v === null || v === undefined || Number.isNaN(v) ? '—' : `${v.toFixed(digits)}${unit}`;

/** `<input type="datetime-local">` value → ISO 8601 UTC without milliseconds offset quirks; '' → undefined. */
export function localInputToIso(v: string | undefined | null): string | undefined {
  if (!v) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

/** ISO → `<input type="datetime-local">` value in local time. */
export function isoToLocalInput(iso: string | undefined | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Display any drift or annotation value without assuming its type. */
export function show(v: unknown): string {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

export const ROLE_LABEL: Record<string, string> = {
  viewer: 'Viewer',
  operator: 'Operator',
  room_power: 'Room power',
  engineer: 'Engineer',
  administrator: 'Administrator'
};

export const KIND_LABEL: Record<string, string> = {
  wake: 'Wake node',
  reboot: 'Reboot node',
  restart_output: "Restart this screen's browser",
  reload_output: 'Reload page',
  identify: 'Identify',
  panel_power: 'Panel power',
  panel_input: 'Panel input',
  room_power: 'Room power',
  capture: 'Capture',
  diagnostics_bundle: 'Diagnostics bundle'
};

export const ALERT_RULE_LABEL: Record<string, string> = {
  node_offline: 'Node offline',
  output_crash_loop: 'Output crash loop',
  drift_unresolved: 'Drift unresolved',
  missed_power_transition: 'Missed power transition',
  panel_unreachable: 'Panel unreachable',
  disk_low: 'Disk low',
  clock_offset: 'Clock offset',
  bridge_offline: 'Bridge offline',
  wan_down: 'Wide-area link down'
};

export const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
