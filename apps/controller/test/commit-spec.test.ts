import { expect, test } from 'bun:test';
import { MemoryStore } from '@ove/store';
import { generateKeys, verifyDocument, type NodeSpec } from '@ove/spec-schema';
import type { Ctx } from '../src/context';
import { commitSpec } from '../src/derive';

test('the generation rises only when the content changes, and every version is signed', async () => {
  const keys = generateKeys();
  let now = new Date('2026-12-17T10:00:00Z');
  const ctx = { store: new MemoryStore(), keys, clock: () => now } as unknown as Ctx;
  const body = { schema: 1, node: 'n1', outputs: [{ output: 'DP-1', url: 'https://a.example/' }] } as unknown as Omit<NodeSpec, 'generation' | 'issued_at' | 'signature'>;

  const a = await commitSpec<NodeSpec>(ctx, 'node', 'n1', body);
  expect(a).toMatchObject({ changed: true, spec: { generation: 1 } });
  expect(verifyDocument(keys.publicKey, a.spec)).toBe(true);

  now = new Date('2026-12-17T11:00:00Z');
  // same content with keys in another order: same hash, no new generation, original issue time kept
  const reordered = { outputs: body.outputs, node: 'n1', schema: 1 } as typeof body;
  const b = await commitSpec<NodeSpec>(ctx, 'node', 'n1', reordered);
  expect(b.changed).toBe(false);
  expect(b.spec).toEqual(a.spec);

  const c = await commitSpec<NodeSpec>(ctx, 'node', 'n1', { ...body, outputs: [{ output: 'DP-1', url: 'https://b.example/' }] } as typeof body);
  expect(c).toMatchObject({ changed: true, spec: { generation: 2, issued_at: '2026-12-17T11:00:00Z' } });
  expect(verifyDocument(keys.publicKey, c.spec)).toBe(true);
  expect(verifyDocument(keys.publicKey, { ...c.spec, generation: 3 })).toBe(false);

  const history = await ctx.store.collection<{ _id: string }>('spec_history').find({});
  expect(history.map((h) => h._id).sort()).toEqual(['node:n1@1', 'node:n1@2']);
});
