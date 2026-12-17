import { openStore } from '@ove/store';
import { createIngest } from './index';

const store = await openStore(process.env.HWM_STORE ?? 'mongodb://127.0.0.1:27017');
const ingest = createIngest(store);
const server = Bun.serve({ port: Number(process.env.HWM_INGEST_PORT ?? 8081), hostname: process.env.HWM_HOST ?? '0.0.0.0', fetch: ingest.fetch });
console.log(`[ingest] listening on ${server.url}`);
