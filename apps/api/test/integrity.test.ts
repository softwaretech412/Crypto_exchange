import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { type Harness, start } from './harness.js';

/** Goes around the application, straight to the database, as a faulty release or an insider might. */
let h: Harness;
before(async () => { h = await start('integrity'); });
after(() => h.stop());
const refused = (p: Promise<unknown>, pattern: RegExp) => assert.rejects(p, (e: Error) => pattern.test(e.message + JSON.stringify(e)));

describe('database rules', () => {
  it('refuses to rewrite history', async () => {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '20');
    for (const table of ['AuditLog', 'TransactionEvent', 'ComplianceCheck', 'BalanceSnapshot']) {
      const column = table === 'AuditLog' ? 'action' : table === 'BalanceSnapshot' ? 'source' : table === 'ComplianceCheck' ? 'detail' : 'note';
      await refused(h.db.$executeRawUnsafe(`UPDATE "${table}" SET "${column}" = 'x'`), /append-only/);
      await refused(h.db.$executeRawUnsafe(`DELETE FROM "${table}"`), /append-only/);
      await refused(h.db.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`), /append-only/);
    }
    await refused(h.db.$executeRawUnsafe(`UPDATE "Transaction" SET "amount" = 1 WHERE id = '${t.id}'`), /immutable/);
    await refused(h.db.$executeRawUnsafe(`DELETE FROM "Transaction"`), /cannot be deleted/);
  });
  it('refuses settlement without evidence, missing quorum and self-approval', async () => {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '20');
    await refused(h.db.$executeRawUnsafe(`UPDATE "Transaction" SET "status" = 'SETTLED' WHERE id = '${t.id}'`), /settled_needs_evidence/);
    await refused(h.db.$executeRawUnsafe(`UPDATE "Transaction" SET "status" = 'RETURNED' WHERE id = '${t.id}'`), /returned_needs_evidence/);
    await refused(h.db.$executeRawUnsafe(`UPDATE "Transaction" SET "status" = 'AUTHORIZED' WHERE id = '${t.id}'`), /quorum/);
    await refused(h.db.approval.create({ data: { transactionId: t.id, userId: o.treasurer.id, approved: true } }), /Initiator cannot approve/);
  });
  it('refuses an unbalanced journal', async () => {
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '20');
    await refused(h.db.journalEntry.create({ data: { organizationId: o.org.id, transactionId: t.id, memo: 'x', lines: { create: [{ account: 'a', asset: 'USD', amount: 5 }, { account: 'b', asset: 'EUR', amount: -5 }] } } }), /does not balance/);
  });
  it('detects tampering with the audit chain, even with triggers disabled', async () => {
    const o = await h.organization();
    const verify = async () => (await h.call('GET', '/audit/verify', { as: o.auditor })).body;
    await h.call('POST', '/accounts/watch', { as: o.treasurer, body: { label: 'Cold', network: 'ethereum', address: '0x000000000000000000000000000000000000dEaD' } });
    const before = await verify();
    assert.equal(before.valid, true);
    assert.ok(before.entries > 0);
    await h.db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER USER`);
      await tx.$executeRawUnsafe(`UPDATE "AuditLog" SET "data" = '{"forged":true}' WHERE "sequence" = 3`);
      await tx.$executeRawUnsafe(`ALTER TABLE "AuditLog" ENABLE TRIGGER USER`);
    });
    const after = await verify();
    assert.equal(after.valid, false);
    assert.equal(after.brokenAt, '3');
  });
});
