import { Injectable } from '@nestjs/common';
import { ProviderError } from '../common/errors.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import { type FinancialAccount, Prisma } from '../generated/prisma/client.js';
import type { ReportedBalance } from '../integrations/ports.js';
import { Integrations } from '../integrations/registry.js';

/** The only writer of BalanceSnapshot. Every figure comes straight from a provider or a node. */
@Injectable()
export class BalancesService {
  constructor(private readonly db: PrismaService, private readonly integrations: Integrations) {}

  async refresh(a: FinancialAccount) {
    const reported = await this.read(a);
    if (reported.some((b) => !b.total.isFinite() || !b.available.isFinite() || Number.isNaN(b.asOf.getTime()))) throw new ProviderError(a.provider, 'UNKNOWN', 'malformed balance');
    const now = Date.now();
    await this.db.balanceSnapshot.createMany({
      data: reported.map((b) => ({ accountId: a.id, asset: b.asset, total: b.total, available: b.available, asOf: new Date(Math.min(b.asOf.getTime(), now)), source: a.provider, sourceRef: b.ref })),
    });
    return this.latest(a.id);
  }

  latest(accountId: string) {
    return this.db.balanceSnapshot.findMany({ where: { accountId }, orderBy: [{ asset: 'asc' }, { receivedAt: 'desc' }], distinct: ['asset'] });
  }

  /**
   * Amounts leaving the account that a balance may not show yet. `since` is the moment the balance describes (asOf), not
   * when we fetched it: a bank can keep serving yesterday's report after today's payments have settled.
   */
  async committed(tx: Tx, accountId: string, asset: string, since: Date, excludeId?: string): Promise<Prisma.Decimal> {
    const { _sum } = await tx.transaction.aggregate({
      _sum: { amount: true },
      where: {
        sourceAccountId: accountId, asset, id: { not: excludeId },
        OR: [
          { status: { in: ['COMPLIANCE_HOLD', 'PENDING_APPROVAL', 'AUTHORIZED', 'SUBMITTING', 'SUBMITTED', 'NEEDS_REVIEW'] } },
          { status: { in: ['SETTLED', 'RECONCILED'] }, settledAt: { gt: since } },
        ],
      },
    });
    return _sum.amount ?? new Prisma.Decimal(0);
  }

  private read(a: FinancialAccount): Promise<ReportedBalance[]> {
    switch (a.kind) {
      case 'BANK': return this.integrations.require('banking').getBalances(a.externalId);
      case 'CUSTODY_WALLET': return this.integrations.require('custody').getBalances(a.externalId, a.network!);
      case 'WATCH_WALLET': return this.integrations.chain(a.network!).getBalances(a.address!);
      case 'INVESTMENT': return this.integrations.require('investment').getBalances(a.externalId);
    }
  }
}
