// A simulated site for the console and for Vizzy's contract tests: `bun tooling/sim/src/main.ts`.
import { startSite } from './site';

const site = await startSite({ nodes: Number(process.env.SIM_NODES ?? 4), outputsPerNode: Number(process.env.SIM_OUTPUTS ?? 4), legacyNodes: 1, fast: false, config: { alertIntervalMs: 15000 } });
site.hwm.startBackground();
console.log(`[sim] controller ${site.base} (API ${site.base}/api/v1). Sign in as ${site.admin}; the dev code is returned by /auth/email/start.`);
console.log(`[sim] desired state in ${site.desiredDir}`);
console.log(`[sim] run the console with: HWM_API=${site.base} bun --cwd apps/console run dev`);
