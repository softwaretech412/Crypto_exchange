import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AccountsModule } from '../accounts/accounts.controller.js';
import { BalancesService } from '../accounts/balances.service.js';
import type { OrgPrincipal } from '../auth/auth.service.js';
import { Allow, OrgCaller } from '../auth/guard.js';
import { PrismaService } from '../database/prisma.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { isFiat } from '../integrations/networks.js';
import { Integrations } from '../integrations/registry.js';

@Injectable()
export class TreasuryService {
  constructor(private readonly db: PrismaService, private readonly balances: BalancesService, private readonly integrations: Integrations) {}

  async overview(p: OrgPrincipal) {
    const { organizationId } = p;
    const accounts = await this.db.financialAccount.findMany({ where: { organizationId } });
    // A wallet that was watched before its vault was connected is one wallet, and the custodian's figure counts.
    const place = (a: (typeof accounts)[number]) => `${a.network}:${a.address?.toLowerCase()}`;
    const held = new Set(accounts.filter((a) => a.kind === 'CUSTODY_WALLET' && a.verification === 'VERIFIED').map(place));
    const repeated = new Set(accounts.filter((a) => a.kind === 'WATCH_WALLET' && held.has(place(a))).map((a) => a.id));
    const price = (asset: string) => this.integrations.adapters.rates?.usdPrice(asset) ?? Promise.resolve(null);
    const positions = (await Promise.all(accounts.map(async (a) => Promise.all((await this.balances.latest(a.id)).map(async (b) => {
      const rate = await price(b.asset);
      return {
        accountId: a.id, account: a.label, kind: a.kind, network: a.network, verified: a.verification === 'VERIFIED', asset: b.asset, total: b.total, available: b.available,
        committed: await this.balances.committed(this.db, a.id, b.asset, b.asOf), usdValue: rate ? b.total.mul(rate).toDecimalPlaces(2) : null, source: b.source, asOf: b.asOf, receivedAt: b.receivedAt,
      };
    }))))).flat();

    // Only verified accounts count. Watched addresses are shown but excluded, because ownership is not proven.
    const counted = positions.filter((x) => x.verified && !repeated.has(x.accountId));
    const zero = new Prisma.Decimal(0);
    const sum = (rows: typeof positions) => (rows.length ? rows.reduce((s, r) => s.add(r.usdValue ?? 0), zero) : null);
    const byAsset = [...new Set(counted.map((c) => c.asset))].map((asset) => {
      const rows = counted.filter((c) => c.asset === asset);
      return { asset, total: rows.reduce((s, r) => s.add(r.total), zero), available: rows.reduce((s, r) => s.add(r.available), zero), committed: rows.reduce((s, r) => s.add(r.committed), zero), usdValue: rows.every((r) => r.usdValue) ? sum(rows) : null };
    });
    const [statuses, activity, exceptions] = await Promise.all([
      this.db.transaction.groupBy({ by: ['status'], where: { organizationId }, _count: true }),
      this.db.$queryRaw<{ day: string; kind: string; count: number; usd: Prisma.Decimal }[]>`
        SELECT to_char("settledAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, "kind"::text AS kind, count(*)::int AS count, coalesce(sum("usdValue"), 0) AS usd
        FROM "Transaction" WHERE "organizationId" = ${organizationId}::uuid AND "status" IN ('SETTLED','RECONCILED') AND "settledAt" > now() - interval '30 days' GROUP BY 1, 2 ORDER BY 1`,
      this.db.reconciliationException.findMany({ where: { organizationId, status: 'OPEN' }, include: { transaction: { select: { reference: true } } }, orderBy: { createdAt: 'desc' } }),
    ]);
    return {
      totals: { portfolioUsd: sum(counted), fiatUsd: sum(counted.filter((c) => isFiat(c.asset))), digitalUsd: sum(counted.filter((c) => ['CUSTODY_WALLET', 'WATCH_WALLET'].includes(c.kind))), investmentUsd: sum(counted.filter((c) => c.kind === 'INVESTMENT')), unpriced: counted.filter((c) => !c.usdValue).map((c) => c.asset) },
      byAsset, positions, statuses: Object.fromEntries(statuses.map((s) => [s.status, s._count])), activity, exceptions,
    };
  }
}

@ApiTags('treasury') @ApiBearerAuth()
@Controller()
export class TreasuryController {
  constructor(private readonly treasury: TreasuryService, private readonly integrations: Integrations) {}
  @Allow('accounts:read') @Get('treasury/overview') overview(@OrgCaller() p: OrgPrincipal) { return this.treasury.overview(p); }
  @ApiTags('integrations') @Allow('self') @Get('integrations') describe() { return this.integrations.describe(); }
  @ApiTags('integrations') @Allow('self') @Get('integrations/networks') networks() { return this.integrations.networks(); }
}

@Module({ imports: [AccountsModule], controllers: [TreasuryController], providers: [TreasuryService] })
export class TreasuryModule {}
