// Operator tool for Modern Treasury.
//   npm run bank                                      check the key and list accounts (read only)
//   npm run bank assign <account id> <organization>   record which institution owns an account
//   npm run bank pay <account id> <payee id>          send a 1.00 test payment and follow it (sandbox only)
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadEnv } from '../config/env.js';
import { Prisma } from '../generated/prisma/client.js';
import { ModernTreasuryAdapter } from '../integrations/modern-treasury/modern-treasury.adapter.js';

const FOLLOW_MS = 10 * 60_000;
const [command = 'check', account, target] = process.argv.slice(2);

try {
  const env = loadEnv();
  if (!env.MODERN_TREASURY_API_KEY) throw new Error('MODERN_TREASURY_ORG_ID and MODERN_TREASURY_API_KEY are not set in apps/api/.env');
  const mt = new ModernTreasuryAdapter(env);
  await mt.checkKey();
  console.log(`ok    key accepted, ${env.APP_ENV} mode`);

  if (command === 'check') await check(mt);
  else if (command === 'assign' && account && target) {
    if (!/^[0-9a-f-]{36}$/i.test(target)) throw new Error('The organization must be its ID from the platform (Settings)');
    console.log(`ok    ${account} belongs to ${(await mt.assign(account, target)).ownerTag}`);
  } else if (command === 'pay' && account && target) {
    if (env.APP_ENV !== 'sandbox') throw new Error('Test payments are allowed in sandbox only');
    await pay(mt, account, target);
  } else throw new Error('Use: bank | bank assign <account id> <organization id> | bank pay <account id> <payee id>');
} catch (e) {
  console.error(`FAIL  ${(e as Error).message}`);
  process.exitCode = 1;
}

async function check(mt: ModernTreasuryAdapter) {
  const accounts = await mt.accounts();
  if (!accounts.length) console.log('note  no internal accounts yet; open one in the Modern Treasury dashboard');
  for (const a of accounts) {
    const balance = await mt.getBalances(a.id).then(([b]) => `${b!.available.toFixed(2)} ${b!.asset} available as of ${b!.asOf.toISOString()}`, (e: Error) => `no usable balance: ${e.message}`);
    console.log(`      ${a.id}  ${a.name}  ${a.currency}\n        owner: ${a.ownerTag ?? 'not assigned'}\n        ${balance}`);
  }
}

async function pay(mt: ModernTreasuryAdapter, sourceExternalId: string, destination: string) {
  const { currency } = await mt.verifyAccount(sourceExternalId);
  const id = randomUUID();
  const req = { id, reference: 'SANDBOX-CHECK', asset: currency, amount: new Prisma.Decimal(1), sourceExternalId, destination, crossBorder: false };
  const { providerRef } = await mt.submit(req);
  console.log(`ok    accepted as ${providerRef}`);
  if ((await mt.submit(req)).providerRef !== providerRef) throw new Error('Sending the same payment twice created a second one');
  console.log('ok    sending it again created no second payment');

  let seen = '';
  for (const end = Date.now() + FOLLOW_MS; Date.now() < end; await sleep(5_000)) {
    const s = await mt.lookup(id);
    if (!s) continue; // Not visible in the list yet.
    if (s.providerStatus !== seen) console.log(`      ${new Date().toISOString()}  ${(seen = s.providerStatus)} (${s.state})`);
    if (s.state === 'PENDING') continue;
    console.log(`${s.state === 'SETTLED' ? 'ok   ' : 'note '} final state ${s.state}, reconciled: ${s.reconciled}`);
    return;
  }
  throw new Error(`No final state after ${FOLLOW_MS / 60_000} minutes; look at ${providerRef} in the dashboard`);
}
