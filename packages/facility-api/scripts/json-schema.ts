// Generates JSON Schema for non-TypeScript clients with Zod 4's own output.
import { z } from 'zod';
import * as api from '../src/index';

const defs: Record<string, unknown> = {};
for (const [name, value] of Object.entries(api)) {
  if (value instanceof z.ZodType) {
    try {
      defs[name] = z.toJSONSchema(value, { unrepresentable: 'any', io: 'input' });
    } catch {
      // generic helpers such as Page() are functions, not schemas
    }
  }
}
const out = new URL('../dist/schema.json', import.meta.url);
await Bun.write(out, JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', $defs: defs }, null, 2));
console.log(`wrote ${Object.keys(defs).length} schemas to ${out.pathname}`);
