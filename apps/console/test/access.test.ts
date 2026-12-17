import { describe, expect, test } from 'bun:test';

import { allowedKinds, canHold, hasRole, safeRedirect, scopeLabel } from '../src/lib/access';
import { auditCsv } from '../src/lib/auditCsv';
import { csvCell, toCsv } from '../src/lib/csv';
import { buildRequest, isTerminal, progressText } from '../src/lib/operations';
import { termReview } from '../src/lib/review';

const T = '2026-12-17T14:00:00Z';
const NOW = Date.parse(T);
const DAY = 86_400_000;
const grant = (o: Record<string, unknown> = {}) => ({
  id: 'g1', subject: { kind: 'person' as const, id: 'p-grace' }, role: 'operator' as const, scope: { kind: 'site' as const, id: 'observatory' },
  granted_by: 'p-admin', reason: 'Operator', created_at: '2026-01-01T00:00:00Z', expires_at: null, last_used: null, ...o
});

describe('allowed actions', () => {
  const allowed = [
    { target: 'observatory', kinds: ['restart_output' as const, 'reboot' as const], holds: false },
    { target: 'observatory-room', kinds: ['room_power' as const], holds: true }
  ];
  test('union over every enclosing ID', () => {
    expect([...allowedKinds(allowed, ['obs-node-05/DP-4', 'obs-node-05', 'observatory'])].sort()).toEqual(['reboot', 'restart_output']);
    expect([...allowedKinds(allowed, ['observatory', 'observatory-room'])].sort()).toEqual(['reboot', 'restart_output', 'room_power']);
    expect(allowedKinds(undefined, ['observatory']).size).toBe(0);
  });
  test('holds', () => {
    expect(canHold(allowed, ['observatory'])).toBe(false);
    expect(canHold(allowed, ['observatory', 'observatory-room'])).toBe(true);
  });
});

describe('roles', () => {
  const me = (grants: ReturnType<typeof grant>[]) => ({
    person: { id: 'p-grace', name: 'Grace', email: 'g@example.org', status: 'active' as const, source: 'local' as const, expires_at: null, last_seen: null },
    grants
  });
  test('administrator implies every role; expired grants do not count', () => {
    expect(hasRole(me([grant({ role: 'administrator' })]), ['engineer'], NOW)).toBe(true);
    expect(hasRole(me([grant({ role: 'engineer', expires_at: '2026-12-01T00:00:00Z' })]), ['engineer'], NOW)).toBe(false);
    expect(hasRole(me([grant()]), ['engineer'], NOW)).toBe(false);
    expect(hasRole(undefined, ['viewer'])).toBe(false);
  });
  test('scopeLabel', () => {
    expect(scopeLabel({ kind: 'all', id: null })).toBe('All sites');
    expect(scopeLabel({ kind: 'room', id: 'laboratory' })).toBe('Room laboratory');
  });
  test('safeRedirect only follows same-site paths', () => {
    expect(safeRedirect('/walls/observatory?pos=4:2')).toBe('/walls/observatory?pos=4:2');
    expect(safeRedirect('//evil.example')).toBe('/');
    expect(safeRedirect('https://evil.example')).toBe('/');
    expect(safeRedirect('/\\evil.example')).toBe('/');
    expect(safeRedirect('/sign-in')).toBe('/');
    expect(safeRedirect(undefined)).toBe('/');
  });
});

describe('term review', () => {
  test('never-used first, then least recently used; marks unused and expiring', () => {
    const rows = termReview(
      [
        grant({ id: 'recent', last_used: new Date(NOW - DAY).toISOString() }),
        grant({ id: 'old', last_used: new Date(NOW - 97 * DAY).toISOString() }),
        grant({ id: 'never' }),
        grant({ id: 'expiring', last_used: T, expires_at: new Date(NOW + 3 * DAY).toISOString() })
      ],
      NOW
    );
    expect(rows.map((r) => r.grant.id)).toEqual(['never', 'old', 'recent', 'expiring']);
    expect(rows.find((r) => r.grant.id === 'old')!.unused).toBe(true);
    expect(rows.find((r) => r.grant.id === 'never')!.unused).toBe(true);
    expect(rows.find((r) => r.grant.id === 'recent')!.unused).toBe(false);
    expect(rows.find((r) => r.grant.id === 'expiring')!.expiringSoon).toBe(true);
  });
});

describe('csv', () => {
  test('quotes and neutralises formulas', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(null)).toBe('');
    expect(toCsv(['a', 'b'], [[1, 'x\ny']])).toBe('a,b\r\n1,"x\ny"\r\n');
  });
  test('audit export has one row per record', () => {
    const csv = auditCsv([
      { id: 'a1', time: T, actor: { kind: 'person', id: 'p-amira' }, via: 'delegated', via_client: 'vizzy-production', action: 'restart_output', targets: ['obs-node-05/DP-4'], reason: 'Screen 4 crashed', outcome: 'succeeded', operation: 'op-1' }
    ]);
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(`${T},person,p-amira,delegated,vizzy-production,restart_output,obs-node-05/DP-4,Screen 4 crashed,succeeded,op-1,a1`);
  });
});

describe('operations', () => {
  const draft = { kind: 'room_power' as const, targets: ['observatory-room'], params: { power: 'off' as const } };
  test('buildRequest validates with the contract and keeps key and preview', () => {
    const key = '6f1c0e9a-1111-4222-8333-944455556666';
    const body = buildRequest(draft, key, 'End of day', true);
    expect(body).toMatchObject({ kind: 'room_power', idempotency_key: key, preview: true, reason: 'End of day' });
    expect(() => buildRequest(draft, key, 'no', false)).toThrow();
  });
  test('terminal states and progress text', () => {
    expect(isTerminal('running')).toBe(false);
    expect(isTerminal('deadline_exceeded')).toBe(true);
    const steps = [
      { name: 'reboot', status: 'passed' as const, at: T },
      { name: 'node_connected', status: 'pending' as const }
    ];
    expect(progressText({ status: 'running', steps, error: null })).toBe('Running. 1 of 2 steps passed. Next: node connected.');
    expect(progressText({ status: 'failed', steps: [{ name: 'node_connected', status: 'failed' as const, detail: 'timeout' }], error: { code: 'x', message: 'Node did not return.' } })).toBe(
      'Failed. 0 of 1 steps passed. Failed at node connected: timeout. Node did not return.'
    );
  });
});
