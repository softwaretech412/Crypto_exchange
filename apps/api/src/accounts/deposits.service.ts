import { Inject, Injectable } from '@nestjs/common';
import { ProviderError } from '../common/errors.js';
import { evaluateDeposit, policyOf } from '../compliance/engine.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import { type Deposit, type FinancialAccount, Prisma } from '../generated/prisma/client.js';
import type { IncomingPage } from '../integrations/ports.js';
import { Integrations } from '../integrations/registry.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';

const DAY = 86_400_000;

/** The only writer of Deposit. Rows come from the bank's posted entries or from our own node, never from a person. */
@Injectable()
export class DepositsService {
  constructor(private readonly db: PrismaService, private readonly integrations: Integrations, private readonly realtime: RealtimeGateway, @Inject(ENV) private readonly env: Env) {}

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
      const rows = await tx.deposit.createManyAndReturn({
        skipDuplicates: true,
        data: page.items.map((i) => ({
          organizationId: a.organizationId, accountId: a.id, externalId: i.externalId, asset: i.asset, amount: i.amount, usdValue: prices.get(i.asset)?.mul(i.amount).toDecimalPlaces(2) ?? null,
          sender: i.sender, description: i.description?.slice(0, 500), isReturn: i.isReturn ?? false, source: a.kind === 'BANK' ? a.provider : 'chain', occurredAt: i.occurredAt,
        })),
      });
      await this.monitor(tx, a, rows);
      return rows.length;
    });
    if (added) this.realtime.depositArrived(a.organizationId);
  }

  /** Raises alerts for platform compliance in the same commit as the arrivals. Institutions are never shown them. */
  private async monitor(tx: Tx, a: FinancialAccount, added: Deposit[]) {
    // Watching an address proves nothing about whose money it is, until its owner signs.
    if (!added.length || a.verification !== 'VERIFIED') return;
    const policy = policyOf(this.env);
    const own = new Set((await tx.financialAccount.findMany({ where: { organizationId: a.organizationId, kind: 'CUSTODY_WALLET', address: { not: null } }, select: { address: true } })).map((w) => w.address!.toLowerCase()));
    // Our own returned payments and moves between own wallets are not new money.
    const isNew = (d: Deposit) => !d.isReturn && !(d.sender && own.has(d.sender.toLowerCase()));
    const at = (d: Deposit) => ({ usdValue: d.usdValue?.toNumber() ?? null, createdAt: d.occurredAt });
    const fresh = added.filter(isNew).sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime());
    if (!fresh.length) return;
    const span = policy.patternWindowDays * DAY;
    const known = await tx.deposit.findMany({ where: { organizationId: a.organizationId, id: { notIn: added.map((d) => d.id) }, account: { verification: 'VERIFIED' }, occurredAt: { gte: new Date(fresh[0]!.occurredAt.getTime() - span), lte: new Date(fresh.at(-1)!.occurredAt.getTime() + span) } } });
    const seen = known.filter(isNew).map(at);
    for (const d of fresh) {
      const alerts = evaluateDeposit(at(d), seen, policy);
      seen.push(at(d));
      if (alerts.length) await tx.complianceAlert.createMany({ data: alerts.map((x) => ({ ...x, depositId: d.id, organizationId: a.organizationId })) });
    }
  }

  async list(organizationId: string, from?: 'BANK' | 'CHAIN') {
    const own = await this.db.financialAccount.findMany({ where: { organizationId, kind: 'CUSTODY_WALLET', address: { not: null } }, select: { address: true, label: true } });
    const names = new Map(own.map((a) => [a.address!.toLowerCase(), a.label]));
    const rows = await this.db.deposit.findMany({ where: { organizationId, ...(from && { account: { kind: from === 'BANK' ? 'BANK' : { in: ['CUSTODY_WALLET', 'WATCH_WALLET'] } } }) }, include: { account: { select: { id: true, label: true, kind: true, network: true } } }, orderBy: { occurredAt: 'desc' }, take: 100 });
    // Coins moved between the institution's own wallets are not new money, and the list says so.
    return rows.map((d) => ({ ...d, ownWallet: (d.sender && names.get(d.sender.toLowerCase())) ?? null }));
  }

  private async read(a: FinancialAccount): Promise<IncomingPage | null> {
    if (a.kind === 'BANK') return this.integrations.require('banking').listIncoming(a.externalId, a.depositCursor, a.createdAt);
    if (!a.network || !a.address) return null;
    // The same wallet watched and held in custody is one wallet, so its arrivals are listed once.
    if (a.kind === 'WATCH_WALLET' && (await this.db.financialAccount.findFirst({ where: { organizationId: a.organizationId, kind: 'CUSTODY_WALLET', network: a.network, address: { equals: a.address, mode: 'insensitive' } } }))) return null;
    return this.integrations.chain(a.network).listIncoming(a.address, a.depositCursor);
  }
}
