export * from './types';
export { MemoryStore, matches, getPath } from './memory';
export { MongoStore } from './mongo';
import { MemoryStore } from './memory';
import { MongoStore } from './mongo';
import type { Store } from './types';

/** `memory:` or a `mongodb://` URL. */
export async function openStore(url: string): Promise<Store> {
  if (url === 'memory:' || url === 'memory') return new MemoryStore();
  return MongoStore.connect(url);
}
