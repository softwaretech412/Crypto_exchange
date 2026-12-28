import { Injectable } from '@nestjs/common';
import type { Tx } from '../database/prisma.service.js';
import type { Prisma, Transaction } from '../generated/prisma/client.js';
import type { TransferState } from '../integrations/ports.js';

@Injectable()
export class LedgerService {
  /** Posts once, at settlement, in the same database transaction. The database refuses an entry that does not balance. */
  async postSettlement(tx: Tx, t: Transaction, s: TransferState) {
    const source = `account:${t.sourceAccountId}`;
    const lines: { account: string; asset: string; amount: Prisma.Decimal }[] = [{ account: source, asset: t.asset, amount: t.amount.neg() }];
    if (t.counterpartyId) lines.push({ account: `counterparty:${t.counterpartyId}`, asset: t.asset, amount: t.amount });
    else if (t.kind === 'CRYPTO_WITHDRAWAL') lines.push({ account: `account:${t.destinationAccountId}`, asset: t.asset, amount: t.amount });
    else {
      lines.push({ account: 'clearing:conversion', asset: t.asset, amount: t.amount });
      if (s.received) lines.push({ account: 'clearing:conversion', asset: s.received.asset, amount: s.received.amount.neg() }, { account: `account:${t.destinationAccountId}`, asset: s.received.asset, amount: s.received.amount });
    }
    if (s.fee?.amount.gt(0)) lines.push({ account: source, asset: s.fee.asset, amount: s.fee.amount.neg() }, { account: 'expense:fees', asset: s.fee.asset, amount: s.fee.amount });
    await tx.journalEntry.create({ data: { organizationId: t.organizationId, transactionId: t.id, memo: `Settlement of ${t.reference}`, lines: { create: lines } } });
  }

  /** Undoes the settlement entry with a second one. Whatever the bank kept is a cost, not money that came back. */
  async postReturn(tx: Tx, t: Transaction, received: Prisma.Decimal) {
    const kept = t.amount.minus(received);
    const lines = [{ account: `counterparty:${t.counterpartyId}`, asset: t.asset, amount: t.amount.neg() }, { account: `account:${t.sourceAccountId}`, asset: t.asset, amount: received }];
    if (kept.gt(0)) lines.push({ account: 'expense:return-fees', asset: t.asset, amount: kept });
    await tx.journalEntry.create({ data: { organizationId: t.organizationId, transactionId: t.id, kind: 'RETURN', memo: `Return of ${t.reference}`, lines: { create: lines } } });
  }
}
