// npm run demo: an invented company on simulated providers, in its own database that is recreated on every start.
import { fork, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import * as local from './local-db.mjs';

const api = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.resolve(api, '../web');
const require = createRequire(import.meta.url);
const bin = (pkg, ...file) => path.join(path.dirname(require.resolve(`${pkg}/package.json`)), ...file);
const NAME = 'treasury_demo';
const [WEB, API] = [3100, 4100];

for (const port of [WEB, API, API + 1]) {
  await new Promise((ok, no) => { const s = createServer().once('error', no).listen(port, '127.0.0.1', () => s.close(ok)); })
    .catch(() => { console.error(`Port ${port} is in use. Is the demo already running?`); process.exit(1); });
}

// No setting of the product reaches the demo, so it can never use a real provider key.
const env = { ...process.env };
for (const [, name] of readFileSync(path.join(api, '.env.example'), 'utf8').matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)) delete env[name];
const run = (args, cwd, extra) => promisify(execFile)(process.execPath, args, { cwd, env: { ...env, ...extra }, maxBuffer: 1e8 });

console.log('Preparing the demo. This usually takes less than a minute.');
await local.start();
const c = new pg.Client({ connectionString: local.url('postgres') });
await c.connect();
await c.query(`drop database if exists ${NAME} with (force)`);
await c.query(`create database ${NAME}`);
await c.end();
const DATABASE_URL = local.url(NAME);
try {
  await Promise.all([
    run([bin('typescript', 'bin', 'tsc'), '-p', 'tsconfig.test.json', '--outDir', 'dist-demo'], api),
    run([bin('prisma', 'build', 'index.js'), 'migrate', 'deploy'], api, { DATABASE_URL }),
    run([bin('next', 'dist', 'bin', 'next'), 'build'], web),
  ]);
} catch (e) {
  console.error(e.stdout, e.stderr);
  process.exit(1);
}

const server = fork(path.join(api, 'dist-demo/demo/server.js'), {
  cwd: api,
  env: {
    ...env, APP_ENV: 'sandbox', PORT: String(API), WEB_ORIGIN: `http://localhost:${WEB}`, DATABASE_URL, JWT_SECRET: randomBytes(48).toString('hex'), MASTER_KEY: randomBytes(32).toString('base64'),
    WORKER_ENABLED: 'true', LOG_LEVEL: 'warn', PROHIBITED_COUNTRIES: 'KP,IR', HIGH_RISK_COUNTRIES: 'MM',
  },
});
const site = fork(bin('next', 'dist', 'bin', 'next'), ['start', '-H', '127.0.0.1', '-p', String(WEB), '--keepAliveTimeout', '75000'], {
  cwd: web, silent: true, env: { ...env, API_ORIGIN: `http://127.0.0.1:${API}`, PUBLIC_WS_ORIGIN: `http://localhost:${API}`, DEMO: '1' },
});
let stopping = false;
const stop = (code) => { if (stopping) return; stopping = true; server.kill(); site.kill(); process.exitCode = code; };
for (const [name, child] of [['API', server], ['website', site]]) child.on('exit', (code) => { if (!stopping) console.error(`The demo ${name} stopped (${code}).`); stop(code || 1); });
site.stderr.on('data', (d) => { if (!String(d).includes('standalone')) process.stderr.write(d); });
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => stop(0));
server.on('message', () => console.log(`\nThe demo is ready.\n  Sign-ins and tour (for you):  http://localhost:${API + 1}\n  The product (to show):        http://localhost:${WEB}\n\nPress Ctrl+C to stop.`));
