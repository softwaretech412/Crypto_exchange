// Runs a real PostgreSQL for development, without Docker. Data lives in apps/api/.localdb.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const os = process.platform === 'win32' ? 'windows' : process.platform;
const require = createRequire(createRequire(import.meta.url).resolve('embedded-postgres'));
const { initdb, pg_ctl } = await import(pathToFileURL(require.resolve(`@embedded-postgres/${os}-${process.arch}`)).href);

export const PORT = Number(process.env.LOCAL_DB_PORT ?? 54329);
const dir = path.join(root, '.localdb');
const data = path.join(dir, 'data');
const pwFile = path.join(dir, 'password');

export function url(db = 'treasury') {
  return `postgresql://treasury:${readFileSync(pwFile, 'utf8')}@127.0.0.1:${PORT}/${db}?schema=public`;
}
// Output is discarded: the server would inherit a pipe and keep the caller waiting. See .localdb/postgres.log.
const run = (bin, args) => execFileSync(bin, args, { stdio: 'ignore', timeout: 60_000 });

export function isRunning() {
  try { run(pg_ctl, ['-D', data, 'status']); return true; } catch { return false; }
}

export async function start() {
  if (!existsSync(data)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(pwFile, randomBytes(24).toString('hex'), { mode: 0o600 });
    run(initdb, ['-D', data, '-U', 'treasury', '-A', 'scram-sha-256', `--pwfile=${pwFile}`, '-E', 'UTF8', '--locale=C']);
  }
  if (!isRunning()) run(pg_ctl, ['-D', data, '-l', path.join(dir, 'postgres.log'), '-o', `-p ${PORT} -c listen_addresses=127.0.0.1`, '-w', 'start']);
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url('postgres') });
  await client.connect();
  if (!(await client.query("select 1 from pg_database where datname='treasury'")).rowCount) await client.query('create database treasury');
  await client.end();
  const env = path.join(root, '.env');
  if (!existsSync(env)) {
    const example = readFileSync(path.join(root, '.env.example'), 'utf8');
    writeFileSync(env, example
      .replace(/^DATABASE_URL=.*$/m, `DATABASE_URL=${url()}`)
      .replace(/^JWT_SECRET=.*$/m, `JWT_SECRET=${randomBytes(48).toString('base64url')}`)
      .replace(/^MASTER_KEY=.*$/m, `MASTER_KEY=${randomBytes(32).toString('base64')}`), { mode: 0o600 });
    console.log('Created apps/api/.env with new random secrets.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'start') { await start(); console.log(`PostgreSQL is running on 127.0.0.1:${PORT}`); }
  else if (process.argv[2] === 'stop') { run(pg_ctl, ['-D', data, '-m', 'fast', '-w', 'stop']); console.log('Stopped.'); }
  else { console.error('Usage: local-db.mjs start|stop'); process.exit(1); }
}
