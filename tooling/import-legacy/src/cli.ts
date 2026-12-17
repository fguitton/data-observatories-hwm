#!/usr/bin/env bun
// bun tooling/import-legacy/src/cli.ts --config config.json --site <id> [--room <id>] [--live browsers.json] --out <dir> [--force]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { importLegacy, normaliseLive } from './index.ts';

const USAGE = 'usage: bun tooling/import-legacy/src/cli.ts --config <config.json> --site <id> [--room <id>] [--live <browsers.json>] --out <dir> [--force]';

export function main(argv: string[]): number {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: 'string' },
        site: { type: 'string' },
        room: { type: 'string' },
        live: { type: 'string' },
        out: { type: 'string' },
        force: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false }
      },
      strict: true
    }));
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (!values.config || !values.site || !values.out) {
    console.error(USAGE);
    return 2;
  }
  const out = resolve(values.out);
  if (existsSync(out) && readdirSync(out).length > 0 && !values.force) {
    console.error(`refusing to write into non-empty directory ${out} (use --force)`);
    return 1;
  }

  let result;
  try {
    const config = JSON.parse(readFileSync(values.config, 'utf8'));
    const live = values.live ? normaliseLive(JSON.parse(readFileSync(values.live, 'utf8'))) : undefined;
    result = importLegacy(config, { site: values.site, room: values.room, live });
  } catch (e) {
    console.error(`import failed: ${(e as Error).message}`);
    return 1;
  }

  for (const [rel, text] of Object.entries(result.files)) {
    const path = join(out, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  console.error(`wrote ${Object.keys(result.files).length} draft file(s) to ${out}; review them, then commit by hand`);
  for (const w of result.warnings) console.error(`warning: ${w}`);
  // Secrets go to stdout only, never to disk.
  if (result.secrets.length > 0) {
    console.log('# Secrets to load into the controller (do not commit):');
    for (const s of result.secrets) console.log(`${s.ref}\t${s.value}\t# from legacy device ${s.device}`);
  }
  return 0;
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
