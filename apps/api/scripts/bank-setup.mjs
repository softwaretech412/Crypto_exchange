// Asks for the Modern Treasury settings and writes them to apps/api/.env. The key is not shown or logged.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const file = process.argv[2] ?? path.join(import.meta.dirname, '..', '.env');
let hidden = false;
const output = new Writable({ write(chunk, _enc, done) { if (!hidden) process.stdout.write(chunk); done(); } });
const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();

async function ask(label, check, { secret = false, fallback = '' } = {}) {
  for (;;) {
    process.stdout.write(`${label}${fallback && ` [${secret ? 'Enter keeps the saved one' : fallback}]`}: `);
    hidden = secret;
    const { value, done } = await lines.next();
    hidden = false;
    if (secret) process.stdout.write('\n');
    if (done) throw new Error('Stopped. Nothing was saved.');
    const v = value.trim() || fallback;
    const problem = /^\S+$/.test(v) ? check(v) : 'Enter one value without spaces.';
    if (!problem) return v;
    console.log(`  ${problem}`);
  }
}

try {
  let text = readFileSync(file, 'utf8');
  const prefix = /^APP_ENV=production\s*$/m.test(text) ? 'live-' : 'test-';
  const saved = (name) => (new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1] ?? '').trim();
  const values = {
    MODERN_TREASURY_ORG_ID: await ask('Organization ID', (v) => (/^(test|live)-/.test(v) ? 'That is an API key. Enter the organization ID.' : ''), { fallback: saved('MODERN_TREASURY_ORG_ID') }),
    MODERN_TREASURY_API_KEY: await ask('API key (hidden while you paste)', (v) => (v.startsWith(prefix) ? '' : `This environment needs a key that starts with "${prefix}".`), { secret: true, fallback: saved('MODERN_TREASURY_API_KEY') }),
    MODERN_TREASURY_TIMEZONE: await ask('Bank time zone', (v) => {
      try { new Intl.DateTimeFormat('en', { timeZone: v }); return ''; } catch { return 'Not a known time zone. Example: America/New_York'; }
    }, { fallback: saved('MODERN_TREASURY_TIMEZONE') || 'America/New_York' }),
  };
  for (const [name, value] of Object.entries(values)) {
    const line = new RegExp(`^${name}=.*$`, 'm');
    text = line.test(text) ? text.replace(line, () => `${name}=${value}`) : `${text.trimEnd()}\n${name}=${value}\n`;
  }
  writeFileSync(file, text);
  console.log(`Saved to ${file}`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
rl.close();
