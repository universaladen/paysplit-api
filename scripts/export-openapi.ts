/** Writes openapi.json (and docs/openapi.json) from the route schemas, without needing provider keys. */
import { writeFileSync } from 'node:fs';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Deps } from '../src/core/deps.js';
import { createDb } from '../src/db.js';
import { FieldCipher } from '../src/lib/crypto.js';

const config = loadConfig({
  ...process.env,
  NODE_ENV: 'test',
  DATABASE_URL: process.env.DATABASE_URL ?? 'postgresql://unused',
  DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY ?? 'x'.repeat(32),
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL ?? 'http://localhost:3000',
} as NodeJS.ProcessEnv);
const nope = new Proxy({}, { get: () => () => { throw new Error('not available'); } });
const deps = { db: createDb(config.DATABASE_URL), config, auth: nope, kycProviders: [], payments: nope, email: nope, cipher: new FieldCipher(config.DATA_ENCRYPTION_KEY), log: console, kickWorker: () => undefined } as unknown as Deps;
const app = await buildApp(deps, null);
await app.ready();
const spec = JSON.stringify(app.swagger(), null, 2);
writeFileSync('openapi.json', spec);
console.log(`openapi.json written (${Object.keys((app.swagger() as { paths: object }).paths).length} paths)`);
await app.close();
process.exit(0);
