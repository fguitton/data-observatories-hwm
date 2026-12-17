import { describe, expect, test } from 'bun:test';
import { MemoryStore, MongoStore, type Store } from '../src';

type D = { _id: string; a: number; tags: string[]; nested: { x: string } };

async function exercise(store: Store) {
  const c = store.collection<D>('t-' + crypto.randomUUID());
  await c.put({ _id: '1', a: 1, tags: ['x', 'y'], nested: { x: 'foo' } });
  await c.put({ _id: '2', a: 2, tags: ['y'], nested: { x: 'bar' } });
  await c.put({ _id: '3', a: 3, tags: [], nested: { x: 'Foo2' } });
  expect(await c.insert({ _id: '1', a: 9, tags: [], nested: { x: '' } })).toBe(false);
  expect((await c.get('1'))?.a).toBe(1);
  expect((await c.find({ a: { $gte: 2 } }, { sort: { a: -1 } })).map((d) => d._id)).toEqual(['3', '2']);
  expect((await c.find({ tags: 'y' }, { sort: { a: 1 } })).map((d) => d._id)).toEqual(['1', '2']);
  expect((await c.find({ 'nested.x': { $regex: '^foo', $options: 'i' } }, { sort: { a: 1 } })).map((d) => d._id)).toEqual(['1', '3']);
  expect((await c.find({ $or: [{ a: 1 }, { a: 3 }] }, { sort: { a: 1 }, limit: 1 })).map((d) => d._id)).toEqual(['1']);
  expect((await c.find({ _id: { $in: ['2', '3'] } })).length).toBe(2);
  expect((await c.patch('2', { a: 20 }))?.a).toBe(20);
  expect(await c.count({ a: { $gt: 2 } })).toBe(2);
  expect(await c.deleteMany({ a: { $lt: 2 } })).toBe(1);
  expect(await c.delete('3')).toBe(true);
  expect(await c.count()).toBe(1);
}

describe('store', () => {
  test('memory', async () => exercise(new MemoryStore()));
  test.skipIf(!process.env.HWM_TEST_MONGO)('mongo', async () => {
    const s = await MongoStore.connect(process.env.HWM_TEST_MONGO!, 'ove_hwm_test');
    try {
      await exercise(s);
    } finally {
      await s.close();
    }
  });
});
