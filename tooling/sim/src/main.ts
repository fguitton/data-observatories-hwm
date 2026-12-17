// A simulated site for the console and for Vizzy's contract tests: `bun tooling/sim/src/main.ts`.
// SIM_CHROME=1 (or a path to Chrome) runs the nodes on real Chrome windows instead of the virtual platform.
import { DEFAULT_CHROME } from '@ove/supervisor';
import { startSite } from './site';

const env = process.env;
const chromePath = env.SIM_CHROME && env.SIM_CHROME !== '0' ? (env.SIM_CHROME === '1' ? DEFAULT_CHROME[process.platform] : env.SIM_CHROME) : undefined;
if (env.SIM_CHROME && env.SIM_CHROME !== '0' && !chromePath) throw new Error(`no default Chrome path for ${process.platform}; set SIM_CHROME to the executable`);

const site = await startSite({
  // fewer windows by default in Chrome mode: 2 nodes × 2 outputs
  nodes: Number(env.SIM_NODES ?? (chromePath ? 2 : 4)),
  outputsPerNode: Number(env.SIM_OUTPUTS ?? (chromePath ? 2 : 4)),
  legacyNodes: 1,
  fast: false,
  port: Number(env.SIM_PORT ?? 0),
  storeUrl: env.SIM_STORE,
  smtpUrl: env.SIM_SMTP_URL,
  // the last SIM_UNENROLLED nodes start unenrolled and wait for approval in the console
  unenrolled: Number(env.SIM_UNENROLLED ?? 0),
  // shuffled: the machines' windows hang in another order than the configuration lists them, so wall setup has a puzzle
  // to solve (SIM_SHUFFLE=0 to line them up)
  chrome: chromePath ? { path: chromePath, scale: env.SIM_CHROME_SCALE ? Number(env.SIM_CHROME_SCALE) : undefined, contentPort: Number(env.SIM_CONTENT_PORT ?? 8090), shuffle: env.SIM_SHUFFLE !== '0' } : undefined,
  config: { alertIntervalMs: 15000, consoleUrl: env.SIM_CONSOLE_URL ?? 'http://localhost:3000' }
});
site.hwm.startBackground();
console.log(`[sim] controller ${site.base} (API ${site.base}/api/v1). Sign in as ${site.admin}; the dev code is shown on the sign-in page${env.SIM_SMTP_URL ? ' and mailed through ' + env.SIM_SMTP_URL : ''}.`);
console.log(`[sim] store: ${env.SIM_STORE ?? 'memory (lost on restart)'}`);
console.log(`[sim] nodes: ${chromePath ? `Chrome windows (${chromePath}), wall page at http://127.0.0.1:${site.content!.port}/wall/` : 'virtual platform, no browser windows'}`);
console.log(`[sim] desired state in ${site.desiredDir}`);
console.log(`[sim] run the console with: HWM_API=${site.base} bun --cwd=apps/console run dev`);

// close the Chrome windows with the sim
let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
    void site.stop().finally(() => process.exit(0));
  });
