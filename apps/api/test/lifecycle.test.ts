import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ProviderError } from '../src/common/errors.js';
import { dec } from './doubles.js';
import { ENV } from '../src/config/env.js';
import { type Harness, start } from './harness.js';

let h: Harness;
before(async () => { h = await start('lifecycle'); });
after(() => h.stop());
beforeEach(() => {
  h.doubles.banking.balance = '1000000';
  h.doubles.banking.asOf = undefined;
  h.doubles.screening.matches = [];
  h.doubles.screening.down = false;
  h.doubles.rates.prices.USD = '1';
});
/** The staff rationale is in the audit trail, and nowhere the institution can look. */
async function staffOnly(o: Awaited<ReturnType<Harness['fundedOrganization']>>, id: string, note: string) {
  assert.ok((await h.db.auditLog.findMany({ where: { entityId: id, organizationId: null } })).some((a) => JSON.stringify(a.data).includes(note)));
  for (const path of [`/transactions/${id}`, '/audit']) {
    const r = await h.call('GET', path, { as: o.auditor });
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.body).includes(note), path);
  }
}
const status = async (id: string) => (await h.db.transaction.findUniqueOrThrow({ where: { id } })).status;

describe('payment lifecycle', () => {
  it('goes from initiation to reconciliation, and settles only on provider evidence', async () => {
    const o = await h.fundedOrganization();
    const { status: code, body: t } = await h.pay(o, '2500.50');
    assert.equal(code, 201);
    assert.equal(t.status, 'PENDING_APPROVAL');
    assert.match(t.reference, /^TRX-\d{8}-[A-Z2-7]{8}$/);
    await h.worker.tick();
    assert.equal(await status(t.id), 'PENDING_APPROVAL', 'never executes without approval');
    assert.equal((await h.approve(o.approver, t.id)).body.status, 'AUTHORIZED');
    await h.worker.tick();
    assert.equal(await status(t.id), 'SUBMITTED');
    await h.worker.tick();
    assert.equal(await status(t.id), 'SUBMITTED', 'accepted is not settled');
    h.doubles.banking.set(t.id, { state: 'SETTLED', providerStatus: 'completed' });
    await h.worker.tick();
    const settled = await h.call('GET', `/transactions/${t.id}`, { as: o.auditor });
    assert.equal(settled.body.status, 'SETTLED');
    assert.equal(settled.body.settlementEvidence.providerStatus, 'completed');
    assert.equal(settled.body.reconciledAt, null);
    h.doubles.banking.set(t.id, { reconciled: true });
    await h.worker.tick();
    const { body: done } = await h.call('GET', `/transactions/${t.id}`, { as: o.auditor });
    assert.deepEqual(done.events.map((e: { toStatus: string }) => e.toStatus), ['INITIATED', 'ACCOUNT_VERIFIED', 'FUNDS_VALIDATED', 'PENDING_APPROVAL', 'AUTHORIZED', 'SUBMITTING', 'SUBMITTED', 'SETTLED', 'RECONCILED']);
    assert.deepEqual(done.journals[0].lines.map((l: { amount: string }) => l.amount).sort(), ['-2500.5', '2500.5']);
    assert.equal(h.doubles.banking.submitted.filter((s) => s.id === t.id).length, 1);
    assert.equal(h.doubles.banking.submitted.at(-1)!.crossBorder, true);
  });

  it('replays an idempotency key and refuses its reuse for something else', async () => {
    const o = await h.fundedOrganization();
    const key = randomUUID();
    const [a, b] = await Promise.all([h.pay(o, '10', {}, key), h.pay(o, '10', {}, key)]);
    assert.equal(a.body.id, b.body.id);
    assert.equal(await h.db.transaction.count({ where: { organizationId: o.org.id } }), 1);
    assert.equal((await h.pay(o, '11', {}, key)).body.error.code, 'IDEMPOTENCY_KEY_REUSED');
    assert.equal((await h.pay(o, '11', {}, 'short')).status, 400);
  });

  it('never double-spends when transactions race for the same balance', async () => {
    const o = await h.fundedOrganization();
    h.doubles.banking.balance = '1000';
    const results = await Promise.all(Array.from({ length: 6 }, () => h.pay(o, '400')));
    const live = results.filter((r) => ['PENDING_APPROVAL', 'COMPLIANCE_HOLD'].includes(r.body.status));
    assert.equal(live.length, 2);
    assert.equal(results.filter((r) => r.body.status === 'BLOCKED').length, 4);
  });

  it('still counts a settled payment while the bank keeps serving a report from before it', async () => {
    const o = await h.fundedOrganization();
    h.doubles.banking.balance = '100';
    h.doubles.banking.asOf = new Date(Date.now() - 86_400_000);
    const { body: t } = await h.pay(o, '80');
    await h.approve(o.approver, t.id);
    await h.worker.tick();
    h.doubles.banking.set(t.id, { state: 'SETTLED', providerStatus: 'completed' });
    await h.worker.tick();
    assert.equal(await status(t.id), 'SETTLED');
    assert.equal((await h.pay(o, '80')).body.status, 'BLOCKED', 'the 80 has left, whatever the old report says');
    h.doubles.banking.balance = '20';
    h.doubles.banking.asOf = undefined;
    assert.equal((await h.pay(o, '20')).body.status, 'PENDING_APPROVAL', 'a newer report already includes it');
  });

  it('needs two approvers for high value', async () => {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '150000');
    assert.equal(t.requiredApprovals, 2);
    assert.equal((await h.approve(o.approver, t.id)).body.status, 'PENDING_APPROVAL');
    assert.equal((await h.approve(o.approver, t.id)).body.error.code, 'ALREADY_APPROVED');
    assert.equal((await h.approve(o.approver2, t.id)).body.status, 'AUTHORIZED');
  });
});

describe('uncertain and failed execution', () => {
  const authorized = async () => {
    await h.worker.tick(); // Clears work left by earlier tests, so an injected fault hits the transaction under test.
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '100');
    await h.approve(o.approver, t.id);
    return { o, id: t.id as string };
  };
  it('does not resubmit when the response is lost; it finds the original', async () => {
    const { id } = await authorized();
    h.doubles.banking.loseNextResponse = true;
    await h.worker.tick();
    const events = await h.db.transactionEvent.findMany({ where: { transactionId: id } });
    assert.ok(events.some((e) => e.toStatus === 'NEEDS_REVIEW'));
    await h.worker.tick();
    assert.equal(await status(id), 'SUBMITTED');
    assert.equal(h.doubles.banking.submitted.filter((s) => s.id === id).length, 1);
  });
  it('keeps an unknown outcome open until staff confirm it was never sent', async () => {
    const { o, id } = await authorized();
    h.doubles.banking.failNext = new ProviderError('Double', 'UNKNOWN', 'HTTP 500');
    await h.worker.tick();
    await h.worker.tick();
    assert.equal(await status(id), 'NEEDS_REVIEW');
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const r = await h.call('POST', `/staff/transactions/${id}/not-sent`, { as: staff, body: { otp: await h.otp(staff), note: 'Confirmed with the bank by phone' } });
    assert.equal(r.status, 204);
    assert.equal(await status(id), 'FAILED');
    await staffOnly(o, id, 'Confirmed with the bank by phone');
  });
  it('retries when nothing was sent and fails when the provider refuses', async () => {
    const { id } = await authorized();
    h.doubles.banking.failNext = new ProviderError('Double', 'NOT_SENT', 'ECONNREFUSED');
    await h.worker.tick();
    assert.equal(await status(id), 'AUTHORIZED');
    h.doubles.banking.failNext = new ProviderError('Double', 'REJECTED', 'HTTP 422');
    await h.worker.tick();
    assert.equal(await status(id), 'FAILED');
    assert.equal(await h.db.journalEntry.count({ where: { transactionId: id } }), 0);
  });
  it('stops before submission if the counterparty or balance changed after approval', async () => {
    const { o, id } = await authorized();
    await h.db.counterparty.update({ where: { id: o.payee.id }, data: { externalAccountId: 'attacker' } });
    await h.worker.tick();
    assert.equal(await status(id), 'FAILED');
    const second = await authorized();
    h.doubles.banking.balance = '5';
    await h.worker.tick();
    assert.equal(await status(second.id), 'FAILED');
    assert.ok(!h.doubles.banking.submitted.some((s) => s.id === id || s.id === second.id));
  });
  it('two workers submit once', async () => {
    const { id } = await authorized();
    await Promise.all([h.worker.tick(), h.worker.tick(), h.worker.tick()]);
    assert.equal(h.doubles.banking.submitted.filter((s) => s.id === id).length, 1);
  });
  it('flags money returned after settlement', async () => {
    const { id } = await authorized();
    await h.worker.tick();
    h.doubles.banking.set(id, { state: 'SETTLED', providerStatus: 'completed' });
    await h.worker.tick();
    assert.equal(await status(id), 'SETTLED');
    h.doubles.banking.set(id, { state: 'RETURNED', providerStatus: 'returned' });
    await h.worker.tick();
    assert.equal(await status(id), 'NEEDS_REVIEW');
    assert.ok(await h.db.reconciliationException.findFirst({ where: { transactionId: id, type: 'RETURNED_AFTER_SETTLEMENT' } }));
  });
});

describe('late returns', () => {
  async function returned(paid: string) {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, paid);
    await h.approve(o.approver, t.id);
    await h.worker.tick();
    h.doubles.banking.set(t.id, { state: 'SETTLED', providerStatus: 'completed', reconciled: true });
    await h.worker.tick();
    await h.worker.tick();
    assert.equal(await status(t.id), 'RECONCILED');
    h.doubles.banking.set(t.id, { state: 'RETURNED', providerStatus: 'returned', reason: 'AC01 incorrect account number' });
    await h.db.transaction.update({ where: { id: t.id }, data: { updatedAt: new Date(Date.now() - 16 * 60_000) } });
    await h.worker.tick();
    assert.equal(await status(t.id), 'NEEDS_REVIEW');
    assert.match((await h.db.reconciliationException.findFirstOrThrow({ where: { transactionId: t.id } })).detail, /AC01/);
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const close = async (as = staff) => h.call('POST', `/staff/transactions/${t.id}/returned`, { as, body: { otp: await h.otp(as), note: 'Confirmed on the bank statement' } });
    return { o, id: t.id as string, close };
  }
  const usd = (amount: string) => ({ returned: { asset: 'USD', amount: dec(amount), ref: 'ret-1' } });
  const net = async (id: string) => {
    const lines = await h.db.journalLine.findMany({ where: { entry: { transactionId: id } } });
    return Object.fromEntries([...new Set(lines.map((l) => l.account.split(':')[0]))].map((k) => [k, lines.filter((l) => l.account.startsWith(`${k}:`)).reduce((s, l) => s.plus(l.amount), dec(0)).toFixed()]));
  };

  it('closes a return only on the bank\'s confirmation, then reverses the ledger and frees the amount', async () => {
    const { o, id, close } = await returned('100');
    assert.equal((await close()).body.error.code, 'RETURN_NOT_CONFIRMED');
    h.doubles.banking.set(id, usd('100.01'));
    assert.equal((await close()).body.error.code, 'RETURN_MISMATCH');
    assert.equal(await status(id), 'NEEDS_REVIEW');
    h.doubles.banking.set(id, usd('100'));
    h.doubles.banking.balance = '100';
    assert.equal((await h.pay(o, '100')).body.status, 'BLOCKED', 'still reserved until closed');
    const both = await Promise.all([close(), close()]);
    assert.equal(both.filter((r) => r.status === 204).length, 1);
    assert.equal(await status(id), 'RETURNED');
    assert.deepEqual(await net(id), { account: '0', counterparty: '0' });
    assert.equal((await h.pay(o, '100')).body.status, 'PENDING_APPROVAL', 'free again');
    assert.equal((await close()).body.error.code, 'NOT_APPLICABLE');
    const { body: seen } = await h.call('GET', `/transactions/${id}`, { as: o.auditor });
    assert.deepEqual([seen.journals.length, seen.returnEvidence.returned.amount, seen.exceptions[0].status], [2, '100', 'RESOLVED']);
    assert.equal(h.doubles.banking.submitted.filter((s) => s.id === id).length, 1, 'never sent again');
    await staffOnly(o, id, 'Confirmed on the bank statement');
  });
  it('books what the banks kept as a cost', async () => {
    const { id, close } = await returned('100');
    h.doubles.banking.set(id, usd('85'));
    assert.equal((await close()).status, 204);
    assert.deepEqual(await net(id), { account: '-15', counterparty: '0', expense: '15' });
  });
  it('is for platform compliance only', async () => {
    const { o, id, close } = await returned('100');
    h.doubles.banking.set(id, usd('100'));
    assert.equal((await close(o.admin)).status, 403);
    assert.equal(await status(id), 'NEEDS_REVIEW');
  });
});

describe('blockchain withdrawal', () => {
  const submit = async () => {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '100.25', { kind: 'CRYPTO_WITHDRAWAL', sourceAccountId: o.wallet.id, counterpartyId: o.address.id, asset: 'USDC' });
    assert.equal(t.status, 'PENDING_APPROVAL');
    await h.approve(o.approver, t.id);
    await h.worker.tick();
    h.doubles.custody.set(t.id, { state: 'SETTLED', providerStatus: 'COMPLETED', chainTxHash: '0xabc' });
    return t.id as string;
  };
  it('does not trust the custodian until our node sees the transfer as final', async () => {
    h.doubles.chain.transfer = { found: true, final: false, success: true, confirmations: 3, matches: true };
    const id = await submit();
    await h.worker.tick();
    assert.equal(await status(id), 'SUBMITTED');
    h.doubles.chain.transfer = { found: true, final: true, success: true, confirmations: 64, matches: true, block: '99' };
    await h.worker.tick();
    assert.equal(await status(id), 'RECONCILED');
  });
  it('sends a mismatch between custodian and chain to review', async () => {
    h.doubles.chain.transfer = { found: true, final: true, success: true, confirmations: 64, matches: false };
    const id = await submit();
    await h.worker.tick();
    assert.equal(await status(id), 'NEEDS_REVIEW');
  });
  it('refuses precision the asset does not have, unsupported assets and wrong account types', async () => {
    const o = await h.fundedOrganization();
    const w = { kind: 'CRYPTO_WITHDRAWAL', sourceAccountId: o.wallet.id, counterpartyId: o.address.id, asset: 'USDC' };
    assert.equal((await h.pay(o, '1.0000001', w)).body.error.code, 'INVALID_AMOUNT');
    assert.equal((await h.pay(o, '-5', w)).body.error.code, 'INVALID_AMOUNT');
    assert.equal((await h.pay(o, '1e3', w)).body.error.code, 'INVALID_AMOUNT');
    assert.equal((await h.pay(o, '1', { ...w, asset: 'DOGE' })).body.error.code, 'UNSUPPORTED_ASSET');
    assert.equal((await h.pay(o, '1', { ...w, sourceAccountId: o.bank.id })).status, 422);
  });
});

describe('transfer between own wallets', () => {
  const [A, B] = ['0x000000000000000000000000000000000000000A', '0x000000000000000000000000000000000000000b'];
  const setup = async () => {
    const o = await h.fundedOrganization();
    await h.db.financialAccount.update({ where: { id: o.wallet.id }, data: { address: A } });
    const add = (over: object = {}) => h.db.financialAccount.create({ data: { organizationId: o.org.id, kind: 'CUSTODY_WALLET', label: 'Reserve', provider: 'double', externalId: crypto.randomUUID(), network: 'ethereum', address: B, environment: 'sandbox', verification: 'VERIFIED', createdById: o.admin.id, ...over } });
    const send = (destinationAccountId: string, over: object = {}) => h.pay(o, '100.25', { kind: 'CRYPTO_WITHDRAWAL', sourceAccountId: o.wallet.id, counterpartyId: undefined, destinationAccountId, asset: 'USDC', ...over });
    return { o, add, send };
  };
  it('needs a second person, is confirmed by our node, and credits the other wallet', async () => {
    const { o, add, send } = await setup();
    const to = await add();
    const { body: t } = await send(to.id);
    assert.equal(t.status, 'PENDING_APPROVAL');
    assert.equal((await h.approve(o.treasurer, t.id)).status, 403);
    await h.approve(o.approver, t.id);
    await h.worker.tick();
    assert.equal(h.doubles.custody.submitted.at(-1)!.destination, B);
    h.doubles.custody.set(t.id, { state: 'SETTLED', providerStatus: 'COMPLETED', chainTxHash: '0xabc' });
    h.doubles.chain.transfer = { found: true, final: false, success: true, confirmations: 3, matches: true };
    await h.worker.tick();
    assert.equal(await status(t.id), 'SUBMITTED');
    h.doubles.chain.transfer = { found: true, final: true, success: true, confirmations: 64, matches: true, block: '99' };
    await h.worker.tick();
    await h.worker.tick();
    assert.equal(await status(t.id), 'RECONCILED');
    const { lines } = await h.db.journalEntry.findFirstOrThrow({ where: { transactionId: t.id }, include: { lines: true } });
    assert.deepEqual(new Map(lines.map((l) => [l.account, l.amount.toFixed()])), new Map([[`account:${o.wallet.id}`, '-100.25'], [`account:${to.id}`, '100.25']]));
    await h.db.deposit.create({ data: { organizationId: o.org.id, accountId: to.id, externalId: '0xabc:0', asset: 'USDC', amount: '100.25', sender: A.toLowerCase(), source: 'chain', occurredAt: new Date() } });
    assert.equal((await h.call('GET', '/deposits', { as: o.auditor })).body[0].ownWallet, 'CUSTODY_WALLET');
  });
  it('refuses every address that is not another verified custody wallet of the same institution', async () => {
    const { o, add, send } = await setup();
    const other = await h.fundedOrganization();
    const good = await add();
    assert.equal((await send(o.wallet.id)).status, 422);
    assert.equal((await send(o.bank.id)).status, 422);
    assert.equal((await send(other.wallet.id)).status, 404);
    assert.equal((await send((await add({ kind: 'WATCH_WALLET' })).id)).status, 422);
    assert.equal((await send((await add({ verification: 'PENDING' })).id)).body.error.code, 'ACCOUNT_NOT_VERIFIED');
    assert.equal((await send((await add({ network: 'polygon' })).id)).body.error.code, 'NETWORK_MISMATCH');
    assert.equal((await send((await add({ address: A.toLowerCase() })).id)).status, 422);
    assert.equal((await send(good.id, { counterpartyId: o.address.id })).status, 422);
  });
  it('stops if the wallet changes after approval', async () => {
    const { o, add, send } = await setup();
    const to = await add();
    const { body: t } = await send(to.id);
    await h.approve(o.approver, t.id);
    await h.db.financialAccount.update({ where: { id: to.id }, data: { address: '0x000000000000000000000000000000000000dEaD' } });
    const before = h.doubles.custody.submitted.length;
    await h.worker.tick();
    assert.equal(h.doubles.custody.submitted.length, before);
    assert.notEqual(await status(t.id), 'SUBMITTED');
  });
  it('works on test networks only', async () => {
    const { add, send } = await setup();
    const to = await add();
    const env = h.app.get<{ APP_ENV: string }>(ENV);
    env.APP_ENV = 'production';
    try { assert.equal((await send(to.id)).body.error.code, 'TEST_NETWORKS_ONLY'); } finally { env.APP_ENV = 'sandbox'; }
  });
});

describe('compliance in the lifecycle', () => {
  it('holds when screening is down, and only platform staff can release', async () => {
    const o = await h.fundedOrganization();
    h.doubles.screening.down = true;
    const { body: t } = await h.pay(o, '100');
    assert.equal(t.status, 'COMPLIANCE_HOLD');
    assert.equal(t.statusReason, 'Under compliance review');
    assert.equal((await h.call('POST', `/staff/transactions/${t.id}/decision`, { as: o.admin, body: { otp: '000000', decision: 'APPROVE', note: 'let me through please' } })).status, 403);
    assert.equal((await h.approve(o.approver, t.id)).body.error.code, 'NOT_AWAITING_APPROVAL');
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    assert.equal((await h.call('POST', `/staff/transactions/${t.id}/decision`, { as: staff, body: { otp: await h.otp(staff), decision: 'APPROVE', note: 'Screened manually, no match' } })).status, 204);
    assert.equal(await status(t.id), 'PENDING_APPROVAL');
  });
  it('blocks prohibited countries and exact sanctions matches; holds partial ones', async () => {
    const o = await h.fundedOrganization();
    const kp = await o.party('KP', 'BANK');
    assert.equal((await h.pay(o, '100', { counterpartyId: kp.id })).body.status, 'BLOCKED');
    h.doubles.screening.matches = [{ id: 'x', name: 'Acme', score: 0.99, topics: ['sanction'] }];
    assert.equal((await h.pay(o, '100')).body.status, 'BLOCKED');
    h.doubles.screening.matches = [{ id: 'x', name: 'Acme', score: 0.75, topics: ['sanction'] }];
    assert.equal((await h.pay(o, '100')).body.status, 'COMPLIANCE_HOLD');
  });
  it('detects structuring and does not tell the institution why', async () => {
    const o = await h.fundedOrganization();
    await h.pay(o, '4000');
    await h.pay(o, '4000');
    const { body: t } = await h.pay(o, '4000');
    assert.equal(t.status, 'COMPLIANCE_HOLD');
    assert.ok(await h.db.complianceAlert.findFirst({ where: { transactionId: t.id, rule: 'POSSIBLE_STRUCTURING' } }));
    const seen = JSON.stringify([t, (await h.call('GET', '/audit', { as: o.auditor })).body, (await h.call('GET', '/transactions', { as: o.treasurer })).body]);
    for (const leak of ['STRUCTURING', 'riskScore', 'AGGREGATION', 'SANCTIONS']) assert.ok(!seen.includes(leak), `leaks ${leak}`);
  });
  it('holds without source of funds, and blocks when no balance is reported', async () => {
    const o = await h.fundedOrganization();
    h.doubles.banking.balance = null;
    assert.equal((await h.pay(o, '100')).body.status, 'BLOCKED');
    h.doubles.banking.balance = '1000';
    await h.db.sourceOfFunds.updateMany({ where: { accountId: o.bank.id }, data: { validUntil: new Date(0) } });
    assert.equal((await h.pay(o, '100')).body.status, 'COMPLIANCE_HOLD');
  });
});

describe('treasury', () => {
  it('counts verified accounts only and subtracts committed outflows', async () => {
    const o = await h.fundedOrganization();
    await h.pay(o, '300');
    await h.db.financialAccount.create({ data: { organizationId: o.org.id, kind: 'WATCH_WALLET', label: 'w', provider: 'chain', externalId: randomUUID(), network: 'ethereum', address: '0x0', environment: 'sandbox', createdById: o.admin.id, snapshots: { create: { asset: 'ETH', total: dec(9), available: dec(9), source: 'chain', asOf: new Date() } } } });
    const { body } = await h.call('GET', '/treasury/overview', { as: o.auditor });
    assert.equal(body.totals.portfolioUsd, '1000000');
    assert.equal(body.byAsset[0].committed, '300');
    assert.equal(body.positions.length, 2);
  });
});
