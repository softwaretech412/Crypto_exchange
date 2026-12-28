import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { demoProviders } from '../demo/providers.js';
import { seed } from '../demo/seed.js';
import { AuditService } from '../src/audit/audit.service.js';
import { totp } from '../src/common/crypto.js';
import { Integrations } from '../src/integrations/registry.js';
import { type Harness, start } from './harness.js';

describe('sales demo', () => {
  let h: Harness;
  before(async () => { h = await start('demo'); });
  after(() => h.stop());

  it('fills an empty database with every outcome the tour shows, clearly marked as invented', async () => {
    const providers = demoProviders();
    Object.assign(h.app.get(Integrations).adapters, providers.adapters);
    const { people, password } = await seed(h.app, h.origin, providers);

    const rows = await h.db.transaction.findMany({ orderBy: { id: 'asc' }, include: { organization: true } });
    assert.deepEqual(rows.map((t) => t.status), ['RECONCILED', 'RECONCILED', 'RECONCILED', 'NEEDS_REVIEW', 'COMPLIANCE_HOLD', 'BLOCKED', 'PENDING_APPROVAL']);
    assert.ok(rows.every((t) => t.provider.startsWith('demo_') && (!t.providerRef || t.providerRef.startsWith('DEMO-')) && t.organization.legalName.includes('Demo')));
    assert.equal(rows[4]!.requiredApprovals, 2);
    assert.equal(await h.db.deposit.count(), 5);
    assert.equal((await h.app.get(AuditService).verify()).valid, true);

    // A presenter can sign in with what the helper page shows.
    const t = people.find((p) => p.role === 'TREASURER')!;
    const login = await h.call('POST', '/auth/login', { body: { email: t.email, password, otp: totp(t.secret) } });
    assert.equal(login.status, 200);

    // After the seed, payments take time again instead of settling at once.
    const [bank, payee] = [await h.db.financialAccount.findFirstOrThrow({ where: { externalId: 'DEMO-BANK-USD' } }), await h.db.counterparty.findFirstOrThrow({ where: { name: 'Sample Office Supplies' } })];
    const p = await h.call('POST', '/transactions', { token: login.body.accessToken, headers: { 'Idempotency-Key': 'demo-test-payment-1' }, body: { kind: 'FIAT_PAYMENT', sourceAccountId: bank.id, counterpartyId: payee.id, asset: 'USD', amount: '24500', purpose: 'Live payment' } });
    assert.equal(p.body.status, 'PENDING_APPROVAL');
  });
});
