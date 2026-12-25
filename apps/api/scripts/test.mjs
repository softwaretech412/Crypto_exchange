// Compiles, prepares a migrated template database, then runs every suite in parallel.
// Uses TEST_DATABASE_URL (a server where databases may be created) or the local PostgreSQL.
import { execFile, spawnSync } from 'node:child_process';
import { globSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';

const require = createRequire(import.meta.url);
let admin = process.env.TEST_DATABASE_URL;
if (!admin) {
  const local = await import('./local-db.mjs');
  await local.start();
  admin = local.url('postgres');
}
const template = 'treasury_test_template';
const withDb = (name) => { const u = new URL(admin); u.pathname = `/${name}`; return u.href; };

rmSync('dist-test', { recursive: true, force: true });
const node = (args, env) => promisify(execFile)(process.execPath, args, { env: { ...process.env, ...env } });
const compile = node([path.join(path.dirname(require.resolve('typescript/package.json')), 'bin', 'tsc'), '-p', 'tsconfig.test.json']);
const c = new pg.Client({ connectionString: admin });
await c.connect();
for (const { datname } of (await c.query(`select datname from pg_database where datname like 'treasury_test_%'`)).rows) await c.query(`drop database "${datname}" with (force)`);
await c.query(`create database ${template}`);
await c.end();
const prisma = path.join(path.dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
try {
  await Promise.all([compile, node([prisma, 'migrate', 'deploy'], { DATABASE_URL: withDb(template) })]);
} catch (e) {
  console.error(e.stdout, e.stderr);
  process.exit(1);
}

const files = process.argv.slice(2).length ? process.argv.slice(2) : globSync('dist-test/test/**/*.test.js');
const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files], { stdio: 'inherit', env: { ...process.env, TEST_ADMIN_URL: admin, TEST_TEMPLATE: template } });
process.exit(r.status ?? 1);
