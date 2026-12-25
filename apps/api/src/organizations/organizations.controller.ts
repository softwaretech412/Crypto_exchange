import { Body, Controller, Delete, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { hash } from '@node-rs/argon2';
import { IsBoolean, IsDateString, IsEmail, IsIn, IsNumber, IsOptional, IsUrl, Length, Max, Min } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import type { OrgPrincipal } from '../auth/auth.service.js';
import { Allow, OrgCaller, Public } from '../auth/guard.js';
import { ORG_ROLES } from '../auth/permissions.js';
import { newToken, sha256 } from '../common/crypto.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { IsCountry, Text } from '../common/validation.js';
import { PrismaService } from '../database/prisma.service.js';
import type { CheckOutcome, Prisma } from '../generated/prisma/client.js';
import { Integrations } from '../integrations/registry.js';

export class RegisterDto {
  @Text(2, 200) legalName: string;
  @Text(2, 50) registrationNumber: string;
  @IsCountry() country: string;
  @IsOptional() @IsUrl() website?: string;
  @Text(2, 100) adminName: string;
  @IsEmail() adminEmail: string;
  @Length(14, 200, { message: 'Use at least 14 characters' }) password: string;
}
export class OwnerDto {
  @Text(2, 200) fullName: string;
  @IsDateString({ strict: true }) birthDate: string;
  @IsCountry() nationality: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) ownershipPercent: number;
  @IsBoolean() isController: boolean;
  /** Reference of the identity document in your document store. */
  @Text(2, 200) documentRef: string;
}
export class InviteDto {
  @IsEmail() email: string;
  @Text(2, 100) fullName: string;
  @IsIn(ORG_ROLES) role: (typeof ORG_ROLES)[number];
}
const INVITE_MS = 72 * 3_600_000;

@Injectable()
export class OrganizationsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly integrations: Integrations) {}

  async register(d: RegisterDto) {
    const passwordHash = await hash(d.password);
    return this.db.$transaction(async (tx) => {
      const org = await tx.organization.create({ data: { legalName: d.legalName.trim(), registrationNumber: d.registrationNumber.trim(), country: d.country, website: d.website } });
      const user = await tx.user.create({ data: { organizationId: org.id, email: d.adminEmail.toLowerCase(), fullName: d.adminName, role: 'ORG_ADMIN', status: 'ACTIVE', passwordHash } });
      await this.audit.record(tx, { organizationId: org.id, actorId: user.id, action: 'organization.registered', entityType: 'Organization', entityId: org.id, data: { legalName: org.legalName, country: org.country } });
      return { organizationId: org.id };
    });
  }

  async mine(p: OrgPrincipal) {
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: p.organizationId }, include: { owners: { orderBy: { createdAt: 'asc' } } } });
    // Screening results are for platform compliance only.
    return { ...org, reviewedById: undefined, owners: org.owners.map(({ screening: _s, screeningDetail: _d, ...o }) => o) };
  }

  async addOwner(p: OrgPrincipal, d: OwnerDto) {
    await this.requireEditable(p);
    let screening: CheckOutcome = 'REVIEW';
    let screeningDetail: Prisma.InputJsonValue = { note: 'Not screened: no provider answered' };
    const provider = this.integrations.adapters.screening;
    const result = await provider?.screen({ partyType: 'PERSON', name: d.fullName, country: d.nationality, birthDate: d.birthDate }).catch(() => null);
    if (result) {
      screening = result.matches.length ? 'REVIEW' : 'PASS';
      screeningDetail = { provider: provider!.info.key, matches: result.matches.map((m) => ({ ...m })) };
    }
    return this.db.$transaction(async (tx) => {
      const o = await tx.beneficialOwner.create({ data: { ...d, fullName: d.fullName.trim(), birthDate: new Date(d.birthDate), organizationId: p.organizationId, screening, screeningDetail, screenedAt: result ? new Date() : null } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'owner.added', entityType: 'BeneficialOwner', entityId: o.id, data: { ownershipPercent: d.ownershipPercent }, ip: p.ip });
      return { id: o.id };
    });
  }

  async removeOwner(p: OrgPrincipal, id: string) {
    await this.requireEditable(p);
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.beneficialOwner.deleteMany({ where: { id, organizationId: p.organizationId } });
      if (!count) throw notFound('Owner');
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'owner.removed', entityType: 'BeneficialOwner', entityId: id, ip: p.ip });
    });
  }

  async submit(p: OrgPrincipal) {
    const owners = await this.db.beneficialOwner.findMany({ where: { organizationId: p.organizationId } });
    const total = owners.reduce((s, o) => s + Number(o.ownershipPercent), 0);
    if (!owners.some((o) => o.isController)) throw invalid('Add at least one person who controls the business');
    if (total > 100) throw invalid(`Declared ownership adds up to ${total}%`);
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.organization.updateMany({ where: { id: p.organizationId, status: { in: ['DRAFT', 'REJECTED'] } }, data: { status: 'PENDING_REVIEW', statusReason: null } });
      if (!count) throw conflict('NOT_EDITABLE', 'Already submitted');
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'organization.submitted', entityType: 'Organization', entityId: p.organizationId, ip: p.ip });
    });
    return this.mine(p);
  }

  members(p: OrgPrincipal) {
    return this.db.user.findMany({ where: { organizationId: p.organizationId }, select: { id: true, email: true, fullName: true, role: true, status: true, mfaEnabledAt: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
  }

  /** The link is returned once because no email provider is connected. Only its hash is stored. */
  async invite(p: OrgPrincipal, d: InviteDto) {
    const token = newToken();
    const user = await this.db.$transaction(async (tx) => {
      const u = await tx.user.create({ data: { organizationId: p.organizationId, email: d.email.toLowerCase(), fullName: d.fullName, role: d.role, inviteTokenHash: sha256(token), inviteExpiresAt: new Date(Date.now() + INVITE_MS) } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'member.invited', entityType: 'User', entityId: u.id, data: { role: d.role }, ip: p.ip });
      return u;
    });
    return { id: user.id, inviteToken: token, expiresAt: user.inviteExpiresAt };
  }

  async disable(p: OrgPrincipal, id: string) {
    if (id === p.userId) throw invalid('You cannot disable yourself');
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({ where: { id, organizationId: p.organizationId }, data: { status: 'DISABLED', inviteTokenHash: null, recoveryTokenHash: null, recoveryExpiresAt: null } });
      if (!count) throw notFound('Member');
      await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'member.disabled', entityType: 'User', entityId: id, ip: p.ip });
    });
  }

  private async requireEditable(p: OrgPrincipal) {
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: p.organizationId } });
    if (org.status !== 'DRAFT' && org.status !== 'REJECTED') throw conflict('NOT_EDITABLE', 'Ownership details are locked while under review or approved');
  }
}

@ApiTags('organizations')
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly svc: OrganizationsService) {}
  @Public() @Throttle({ default: { limit: 5, ttl: 3_600_000 } }) @Post('register') register(@Body() d: RegisterDto) { return this.svc.register(d); }
  @ApiBearerAuth() @Allow('org:read') @Get('me') mine(@OrgCaller() p: OrgPrincipal) { return this.svc.mine(p); }
  @ApiBearerAuth() @Allow('kyb:manage') @HttpCode(200) @Post('me/submit') submit(@OrgCaller() p: OrgPrincipal) { return this.svc.submit(p); }
  @ApiBearerAuth() @Allow('kyb:manage') @Post('me/owners') addOwner(@OrgCaller() p: OrgPrincipal, @Body() d: OwnerDto) { return this.svc.addOwner(p, d); }
  @ApiBearerAuth() @Allow('kyb:manage') @HttpCode(204) @Delete('me/owners/:id') removeOwner(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.removeOwner(p, id); }
  @ApiBearerAuth() @Allow('org:read') @Get('me/members') members(@OrgCaller() p: OrgPrincipal) { return this.svc.members(p); }
  @ApiBearerAuth() @Allow('members:manage') @Post('me/members') invite(@OrgCaller() p: OrgPrincipal, @Body() d: InviteDto) { return this.svc.invite(p, d); }
  @ApiBearerAuth() @Allow('members:manage') @HttpCode(204) @Delete('me/members/:id') disable(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.disable(p, id); }
}

@Module({ controllers: [OrganizationsController], providers: [OrganizationsService] })
export class OrganizationsModule {}
