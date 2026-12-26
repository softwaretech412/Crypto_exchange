import { Body, Controller, Get, Inject, Injectable, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEnum, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { verifyMessage } from 'viem';
import { AuditService } from '../audit/audit.service.js';
import type { OrgPrincipal } from '../auth/auth.service.js';
import { Allow, OrgCaller } from '../auth/guard.js';
import { conflict, forbidden, invalid, notFound } from '../common/errors.js';
import { Text } from '../common/validation.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import { AccountKind, type FinancialAccount } from '../generated/prisma/client.js';
import { isValidAddress, network, networkIds, normalizeAddress } from '../integrations/networks.js';
import type { VerifiedAccount } from '../integrations/ports.js';
import { Integrations } from '../integrations/registry.js';
import { BalancesService } from './balances.service.js';
import { DepositsService } from './deposits.service.js';

export class ConnectAccountDto {
  @Text(2, 100) label: string;
  /** Account ID at the provider. */
  @IsString() @MaxLength(100) externalId: string;
}
export class ConnectCustodyDto extends ConnectAccountDto {
  @IsIn(networkIds) network: string;
}
export class CreateWalletDto {
  @Text(2, 100) label: string;
  @IsIn(networkIds) network: string;
}
export class WatchWalletDto extends CreateWalletDto {
  @IsString() @MaxLength(100) address: string;
}
export class OwnershipDto {
  @Matches(/^0x[0-9a-fA-F]{130,2000}$/, { message: 'Paste the full 0x signature' }) signature: `0x${string}`;
}
export class AccountQuery {
  @IsOptional() @IsEnum(AccountKind) kind?: AccountKind;
}

@Injectable()
export class AccountsService {
  constructor(private readonly db: PrismaService, private readonly integrations: Integrations, private readonly balances: BalancesService, private readonly deposits: DepositsService, private readonly audit: AuditService, @Inject(ENV) private readonly env: Env) {}

  async connect(p: OrgPrincipal, kind: 'BANK' | 'CUSTODY_WALLET' | 'INVESTMENT', dto: ConnectAccountDto & { network?: string }) {
    await this.requireApprovedOrg(p);
    const adapter = this.integrations.require(({ BANK: 'banking', CUSTODY_WALLET: 'custody', INVESTMENT: 'investment' } as const)[kind]);
    const v: VerifiedAccount = await (adapter as { verifyAccount(id: string, network?: string): Promise<VerifiedAccount> }).verifyAccount(dto.externalId, dto.network);
    // The provider's own record must name this institution. Otherwise knowing an account ID would be enough to claim it.
    if (v.ownerTag !== p.organizationId) throw forbidden('The provider does not list this account as yours. Ask the platform operator to assign it.', 'ACCOUNT_NOT_OWNED');
    return this.save(p, { kind, label: dto.label, provider: adapter.info.key, externalId: dto.externalId, currency: v.currency, network: dto.network, address: v.address, verification: 'VERIFIED', verificationDetail: `Confirmed by ${adapter.info.name}: ${v.displayName}`, verifiedAt: new Date() });
  }

  async createWallet(p: OrgPrincipal, dto: CreateWalletDto) {
    await this.requireApprovedOrg(p);
    const { externalId } = await this.integrations.require('custody').createWallet(`${dto.label} (${p.organizationId.slice(-8)})`, p.organizationId, dto.network);
    return this.connect(p, 'CUSTODY_WALLET', { ...dto, externalId });
  }

  async watch(p: OrgPrincipal, dto: WatchWalletDto) {
    this.integrations.chain(dto.network);
    if (!isValidAddress(dto.network, this.env.APP_ENV, dto.address)) throw invalid(`Not a valid ${network(dto.network).name} ${network(dto.network).label[this.env.APP_ENV]} address`, 'INVALID_ADDRESS');
    const address = normalizeAddress(dto.network, dto.address);
    // The same wallet twice would count its balance twice.
    if (await this.db.financialAccount.findFirst({ where: { organizationId: p.organizationId, network: dto.network, address: { equals: address, mode: network(dto.network).family === 'evm' ? 'insensitive' : 'default' } } }))
      throw conflict('ALREADY_EXISTS', 'This wallet is already in your accounts');
    return this.save(p, { kind: 'WATCH_WALLET', label: dto.label, provider: 'chain', externalId: `${p.organizationId}:${dto.network}:${address}`, network: dto.network, address, verification: 'PENDING', verificationDetail: 'Ownership not proven' });
  }

  ownershipMessage(a: FinancialAccount) {
    return `Treasury platform (${a.environment})\nI control ${a.address}\nInstitution: ${a.organizationId}\nWallet record: ${a.id}`;
  }

  async proveOwnership(p: OrgPrincipal, id: string, signature: `0x${string}`) {
    const a = await this.get(p, id);
    if (a.kind !== 'WATCH_WALLET' || network(a.network!).family !== 'evm') throw invalid('Signature proof is available for Ethereum-type watch-only wallets');
    const ok = await verifyMessage({ address: a.address as `0x${string}`, message: this.ownershipMessage(a), signature }).catch(() => false);
    if (!ok) throw invalid('The signature does not match this address and message', 'INVALID_SIGNATURE');
    return this.db.$transaction(async (tx) => {
      const u = await tx.financialAccount.update({ where: { id }, data: { verification: 'VERIFIED', verifiedAt: new Date(), verificationDetail: 'Ownership proven by wallet signature' } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'account.ownership_proven', entityType: 'FinancialAccount', entityId: id, data: { signature }, ip: p.ip });
      return u;
    });
  }

  async list(p: OrgPrincipal, kind?: AccountKind) {
    const accounts = await this.db.financialAccount.findMany({ where: { organizationId: p.organizationId, kind }, orderBy: { createdAt: 'asc' } });
    return Promise.all(accounts.map(async (a) => ({
      ...a, balances: await this.balances.latest(a.id),
      ownershipMessage: a.kind === 'WATCH_WALLET' && a.verification !== 'VERIFIED' && network(a.network!).family === 'evm' ? this.ownershipMessage(a) : undefined,
    })));
  }

  async get(p: OrgPrincipal, id: string) {
    const a = await this.db.financialAccount.findFirst({ where: { id, organizationId: p.organizationId } });
    if (!a) throw notFound('Account');
    return a;
  }

  private async save(p: OrgPrincipal, data: Pick<FinancialAccount, 'kind' | 'label' | 'provider' | 'externalId' | 'verification' | 'verificationDetail'> & Partial<FinancialAccount>) {
    const a = await this.db.$transaction(async (tx) => {
      const row = await tx.financialAccount.create({ data: { ...data, organizationId: p.organizationId, environment: this.env.APP_ENV, createdById: p.userId } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'account.connected', entityType: 'FinancialAccount', entityId: row.id, data: { kind: row.kind, provider: row.provider, externalId: row.externalId }, ip: p.ip });
      return row;
    });
    await this.deposits.sync(a).catch(() => undefined); // Sets where reading starts; the worker retries it.
    // The account is saved either way; the worker retries a balance that is not available yet.
    const balances = await this.balances.refresh(a).catch(() => []);
    return { ...a, balances };
  }

  private async requireApprovedOrg(p: OrgPrincipal) {
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: p.organizationId } });
    if (org.status !== 'APPROVED') throw conflict('ORGANIZATION_NOT_APPROVED', 'Business verification must be approved first');
  }
}

@ApiTags('accounts') @ApiBearerAuth()
@Controller('accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService, private readonly balances: BalancesService) {}

  @Allow('accounts:read') @Get() list(@OrgCaller() p: OrgPrincipal, @Query() q: AccountQuery) { return this.accounts.list(p, q.kind); }
  @Allow('accounts:manage') @Post('bank') bank(@OrgCaller() p: OrgPrincipal, @Body() d: ConnectAccountDto) { return this.accounts.connect(p, 'BANK', d); }
  @Allow('accounts:manage') @Post('investment') investment(@OrgCaller() p: OrgPrincipal, @Body() d: ConnectAccountDto) { return this.accounts.connect(p, 'INVESTMENT', d); }
  @Allow('accounts:manage') @Post('custody') custody(@OrgCaller() p: OrgPrincipal, @Body() d: ConnectCustodyDto) { return this.accounts.connect(p, 'CUSTODY_WALLET', d); }
  /** Creates a new vault wallet at the custodian. */
  @Allow('accounts:manage') @Post('custody/create') create(@OrgCaller() p: OrgPrincipal, @Body() d: CreateWalletDto) { return this.accounts.createWallet(p, d); }
  /** Tracks an address. It can never be spent from here. */
  @Allow('accounts:manage') @Post('watch') watch(@OrgCaller() p: OrgPrincipal, @Body() d: WatchWalletDto) { return this.accounts.watch(p, d); }
  @Allow('accounts:manage') @Post(':id/ownership') prove(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() d: OwnershipDto) { return this.accounts.proveOwnership(p, id, d.signature); }
  /** Asks the provider for current balances now. */
  @Allow('accounts:read') @Post(':id/refresh') async refresh(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.balances.refresh(await this.accounts.get(p, id)); }
}

export class DepositQuery {
  @IsOptional() @IsIn(['BANK', 'CHAIN']) from?: 'BANK' | 'CHAIN';
}
@ApiTags('accounts') @ApiBearerAuth()
@Controller('deposits')
export class DepositsController {
  constructor(private readonly deposits: DepositsService) {}
  /** The latest 100 arrivals. Older ones are in the export. */
  @Allow('accounts:read') @Get() list(@OrgCaller() p: OrgPrincipal, @Query() q: DepositQuery) { return this.deposits.list(p.organizationId, q.from); }
}

@Module({ controllers: [AccountsController, DepositsController], providers: [AccountsService, BalancesService, DepositsService], exports: [BalancesService, DepositsService] })
export class AccountsModule {}
