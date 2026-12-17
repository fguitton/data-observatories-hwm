import { describe, expect, test } from 'bun:test';

import { ageSeconds, formatAge, formatDuration, isoToLocalInput, isStale, localInputToIso, oldest, show } from '../src/lib/format';

const NOW = Date.parse('2026-12-17T14:00:00Z');
const before = (s: number) => new Date(NOW - s * 1000).toISOString();

describe('age and stale', () => {
  test('ageSeconds is whole seconds and never negative', () => {
    expect(ageSeconds(before(42.7), NOW)).toBe(42);
    expect(ageSeconds(new Date(NOW + 5000).toISOString(), NOW)).toBe(0);
    expect(Number.isNaN(ageSeconds('not a time', NOW))).toBe(true);
  });
  test('stale only after 60 s', () => {
    expect(isStale(before(60), NOW)).toBe(false);
    expect(isStale(before(61), NOW)).toBe(true);
    expect(isStale(null, NOW)).toBe(true);
    expect(isStale('garbage', NOW)).toBe(true);
    expect(isStale(before(100), NOW, 120)).toBe(false);
  });
  test('formatAge moves from seconds to minutes, hours, days', () => {
    expect(formatAge(0)).toBe('just now');
    expect(formatAge(42)).toBe('42 s ago');
    expect(formatAge(59)).toBe('59 s ago');
    expect(formatAge(60)).toBe('1 min ago');
    expect(formatAge(5 * 60 + 30)).toBe('5 min ago');
    expect(formatAge(3 * 3600)).toBe('3 h ago');
    expect(formatAge(47 * 3600)).toBe('47 h ago');
    expect(formatAge(3 * 86400)).toBe('3 d ago');
    expect(formatAge(Number.NaN)).toBe('unknown age');
  });
  test('oldest picks the earliest valid time', () => {
    expect(oldest([before(5), null, before(90), 'x', undefined])).toBe(before(90));
    expect(oldest([null, undefined])).toBeNull();
  });
});

describe('other formatters', () => {
  test('formatDuration', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(42)).toBe('42 s');
    expect(formatDuration(600)).toBe('10 min');
    expect(formatDuration(3 * 3600 + 120)).toBe('3 h 2 min');
    expect(formatDuration(3 * 86400 + 3600)).toBe('3 d 1 h');
  });
  test('datetime-local round trip', () => {
    const iso = '2026-12-17T14:30:00.000Z';
    expect(localInputToIso(isoToLocalInput(iso))).toBe(iso);
    expect(localInputToIso('')).toBeUndefined();
    expect(isoToLocalInput(undefined)).toBe('');
  });
  test('show renders unknown drift values', () => {
    expect(show(null)).toBe('—');
    expect(show('HDMI 2')).toBe('HDMI 2');
    expect(show(3)).toBe('3');
    expect(show({ a: 1 })).toBe('{"a":1}');
  });
});
