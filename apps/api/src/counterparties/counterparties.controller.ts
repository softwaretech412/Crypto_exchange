import { Body, Controller, Get, Inject, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsEnum, IsIn, IsString, Matches, MaxLength, ValidateIf } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import type { OrgPrincipal } from '../auth/auth.service.js';
import { AuthService } from '../auth/auth.service.js';
import { Allow, OrgCaller } from '../auth/guard.js';
import { conflict, forbidden, invalid, notFound } from '../common/errors.js';
import { IsCountry, Text } from '../common/validation.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import { CounterpartyKind, PartyType } from '../generated/prisma/client.js';
import { FIAT, isValidAddress, networkIds, normalizeAddress } from '../integrations/networks.js';

export class CreateCounterpartyDto {
  @IsEnum(CounterpartyKind) kind: CounterpartyKind;
  @IsEnum(PartyType) partyType: PartyType;
  /** Full legal name. It is screened, so abbreviations cause false results. */
  @Text(2, 200) name: string;
  @IsCountry() country: string;
  /** Payee ID at the banking provider. Bank details are stored there, not here. */
  @ValidateIf((o: CreateCounterpartyDto) => o.kind === 'BANK') @IsString() @MaxLength(100) externalAccountId?: string;
  @ValidateIf((o: CreateCounterpartyDto) => o.kind === 'BANK') @IsIn(FIAT) currency?: string;
  @ValidateIf((o: CreateCounterpartyDto) => o.kind === 'CRYPTO') @IsIn(networkIds) network?: string;
  @ValidateIf((o: CreateCounterpartyDto) => o.kind === 'CRYPTO') @IsString() @MaxLength(100) address?: string;
}
export class ReviewDto {
  @IsBoolean() approve: boolean;
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code' }) otp: string;
}

@Injectable()
export class CounterpartiesService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly auth: AuthService, @Inject(ENV) private readonly env: Env) {}

  list(p: OrgPrincipal) {
    return this.db.counterparty.findMany({ where: { organizationId: p.organizationId }, orderBy: { createdAt: 'desc' } });
  }

  create(p: OrgPrincipal, d: CreateCounterpartyDto) {
    const crypto = d.kind === 'CRYPTO';
    if (crypto && !isValidAddress(d.network!, this.env.APP_ENV, d.address!)) throw invalid('Not a valid address for that network', 'INVALID_ADDRESS');
    return this.db.$transaction(async (tx) => {
      const c = await tx.counterparty.create({
        data: { organizationId: p.organizationId, createdById: p.userId, kind: d.kind, partyType: d.partyType, name: d.name.trim(), country: d.country, ...(crypto ? { network: d.network, address: normalizeAddress(d.network!, d.address!) } : { externalAccountId: d.externalAccountId, currency: d.currency }) },
      });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'counterparty.created', entityType: 'Counterparty', entityId: c.id, data: { ...d }, ip: p.ip });
      return c;
    });
  }

  async review(p: OrgPrincipal, id: string, d: ReviewDto) {
    const c = await this.db.counterparty.findFirst({ where: { id, organizationId: p.organizationId } });
    if (!c) throw notFound('Counterparty');
    if (c.createdById === p.userId) throw forbidden('Someone else must review a counterparty you added', 'SEPARATION_OF_DUTIES');
    await this.auth.stepUp(p, d.otp);
    return this.db.$transaction(async (tx) => {
      const { count } = await tx.counterparty.updateMany({ where: { id, status: 'PENDING' }, data: { status: d.approve ? 'APPROVED' : 'REJECTED', reviewedById: p.userId, reviewedAt: new Date() } });
      if (!count) throw conflict('ALREADY_REVIEWED', 'This counterparty was already reviewed');
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: d.approve ? 'counterparty.approved' : 'counterparty.rejected', entityType: 'Counterparty', entityId: id, ip: p.ip });
      return tx.counterparty.findUniqueOrThrow({ where: { id } });
    });
  }
}

@ApiTags('counterparties') @ApiBearerAuth()
@Controller('counterparties')
export class CounterpartiesController {
  constructor(private readonly svc: CounterpartiesService) {}
  @Allow('counterparties:read') @Get() list(@OrgCaller() p: OrgPrincipal) { return this.svc.list(p); }
  @Allow('counterparties:create') @Post() create(@OrgCaller() p: OrgPrincipal, @Body() d: CreateCounterpartyDto) { return this.svc.create(p, d); }
  @Allow('counterparties:approve') @Post(':id/review') review(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() d: ReviewDto) { return this.svc.review(p, id, d); }
}

@Module({ controllers: [CounterpartiesController], providers: [CounterpartiesService] })
export class CounterpartiesModule {}
