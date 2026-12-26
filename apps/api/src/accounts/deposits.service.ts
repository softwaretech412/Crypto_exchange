import { Injectable } from '@nestjs/common';
import { ProviderError } from '../common/errors.js';
import { PrismaService } from '../database/prisma.service.js';
import { type FinancialAccount, Prisma } from '../generated/prisma/client.js';
import type { IncomingPage } from '../integrations/ports.js';
import { Integrations } from '../integrations/registry.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

/** The only writer of Deposit. Rows come from the bank's posted entries or from our own node, never from a person. */
@Injectable()
export class DepositsService {
  constructor(private readonly db: PrismaService, private readonly integrations: Integrations, private readonly realtime: RealtimeGateway) {}

  async sync(a: FinancialAccount): Promise<void> {
    const page = await this.read(a);
    if (!page) return;
    if (page.items.some((i) => !i.externalId || !i.amount.isFinite() || i.amount.lte(0) || Number.isNaN(i.occurredAt.getTime()))) throw new ProviderError(a.provider, 'UNKNOWN', 'malformed deposit');
    const prices = new Map<string, Prisma.Decimal | null>();
    for (const asset of new Set(page.items.map((i) => i.asset))) prices.set(asset, (await this.integrations.adapters.rates?.usdPrice(asset).catch(() => null)) ?? null);
    const added = await this.db.$transaction(async (tx) => {
      // Rows and position are saved together. If another worker moved the position first, its rows count.
      const { count: mine } = await tx.financialAccount.updateMany({ where: { id: a.id, depositCursor: a.depositCursor }, data: { depositCursor: page.cursor } });
      if (!mine) return 0;
      const { count } = await tx.deposit.createMany({
        skipDuplicates: true,
        data: page.items.map((i) => ({
          organizationId: a.organizationId, accountId: a.id, externalId: i.externalId, asset: i.asset, amount: i.amount, usdValue: prices.get(i.asset)?.mul(i.amount).toDecimalPlaces(2) ?? null,
          sender: i.sender, description: i.description?.slice(0, 500), isReturn: i.isReturn ?? false, source: a.kind === 'BANK' ? a.provider : 'chain', occurredAt: i.occurredAt,
        })),
      });
      return count;
    });
    if (added) this.realtime.depositArrived(a.organizationId);
  }

  async list(organizationId: string, from?: 'BANK' | 'CHAIN') {
    return this.db.deposit.findMany({ where: { organizationId, ...(from && { account: { kind: from === 'BANK' ? 'BANK' : { in: ['CUSTODY_WALLET', 'WATCH_WALLET'] } } }) }, include: { account: { select: { id: true, label: true, kind: true, network: true } } }, orderBy: { occurredAt: 'desc' }, take: 100 });
  }

  private async read(a: FinancialAccount): Promise<IncomingPage | null> {
    if (a.kind === 'BANK') return this.integrations.require('banking').listIncoming(a.externalId, a.depositCursor, a.createdAt);
    if (!a.network || !a.address) return null;
    // The same wallet watched and held in custody is one wallet, so its arrivals are listed once.
    if (a.kind === 'WATCH_WALLET' && (await this.db.financialAccount.findFirst({ where: { organizationId: a.organizationId, kind: 'CUSTODY_WALLET', network: a.network, address: { equals: a.address, mode: 'insensitive' } } }))) return null;
    return this.integrations.chain(a.network).listIncoming(a.address, a.depositCursor);
  }
}
