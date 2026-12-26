import { Body, Controller, Delete, Get, Headers, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ArrayNotEmpty, ArrayUnique, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import type { Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { OtpDto } from '../auth/auth.controller.js';
import { AuthService, type OrgPrincipal } from '../auth/auth.service.js';
import { Allow, OrgCaller, Public } from '../auth/guard.js';
import { CLIENT_SCOPES } from '../auth/permissions.js';
import { newToken, sha256 } from '../common/crypto.js';
import { notFound } from '../common/errors.js';
import { Text } from '../common/validation.js';
import { PrismaService } from '../database/prisma.service.js';

export class CreateClientDto extends OtpDto {
  @Text(2, 100) name: string;
  @ArrayNotEmpty() @ArrayUnique() @IsIn(CLIENT_SCOPES, { each: true }) scopes: string[];
  @IsInt() @Min(1) @Max(365) days: number;
}
/** Names fixed by RFC 6749, section 4.4. */
export class TokenDto {
  @IsString() @MaxLength(50) grant_type: string;
  @IsOptional() @IsString() @MaxLength(100) client_id?: string;
  @IsOptional() @IsString() @MaxLength(200) client_secret?: string;
  @IsOptional() @IsString() @MaxLength(500) scope?: string;
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

@Injectable()
export class ClientsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly auth: AuthService) {}

  list(p: OrgPrincipal) {
    return this.db.apiClient.findMany({ where: { organizationId: p.organizationId }, omit: { secretHash: true }, include: { createdBy: { select: { fullName: true } } }, orderBy: { createdAt: 'desc' } });
  }
  async create(p: OrgPrincipal, d: CreateClientDto) {
    await this.auth.stepUp(p, d.otp);
    const secret = newToken();
    return this.db.$transaction(async (tx) => {
      const c = await tx.apiClient.create({ data: { organizationId: p.organizationId, name: d.name, scopes: d.scopes, secretHash: sha256(secret), createdById: p.userId, expiresAt: new Date(Date.now() + d.days * 86_400_000) } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'client.created', entityType: 'ApiClient', entityId: c.id, data: { name: d.name, scopes: d.scopes, days: d.days }, ip: p.ip });
      return { clientId: c.id, clientSecret: secret, expiresAt: c.expiresAt };
    });
  }
  async revoke(p: OrgPrincipal, id: string) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.apiClient.updateMany({ where: { id, organizationId: p.organizationId, revokedAt: null }, data: { revokedAt: new Date() } });
      if (!count) throw notFound('Active client');
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'client.revoked', entityType: 'ApiClient', entityId: id, ip: p.ip });
    });
  }

  /** Null for anything wrong, so an answer never tells which part was. */
  async token(id: string, secret: string) {
    const c = UUID.test(id) ? await this.db.apiClient.findUnique({ where: { id } }) : null;
    // The secret has 256 random bits, so a fast hash is enough. Both digests have the same length.
    const same = timingSafeEqual(Buffer.from(sha256(secret)), Buffer.from(c?.secretHash ?? sha256('')));
    if (!c || !same || c.revokedAt || c.expiresAt < new Date()) return null;
    await this.db.apiClient.update({ where: { id }, data: { lastUsedAt: new Date() } });
    return { ...this.auth.issueClientToken(c.id), scope: c.scopes.join(' ') };
  }
}

@ApiTags('organizations') @ApiBearerAuth()
@Controller('organizations/me/api-clients')
export class ClientsController {
  constructor(private readonly svc: ClientsService) {}
  @Allow('members:manage') @Get() list(@OrgCaller() p: OrgPrincipal) { return this.svc.list(p); }
  /** The secret is returned once. Clients can only read. */
  @Allow('members:manage') @Post() create(@OrgCaller() p: OrgPrincipal, @Body() d: CreateClientDto) { return this.svc.create(p, d); }
  @Allow('members:manage') @HttpCode(204) @Delete(':id') revoke(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.revoke(p, id); }
}

@ApiTags('auth')
@Controller('oauth')
export class TokenController {
  constructor(private readonly svc: ClientsService) {}
  /** OAuth 2.0 client credentials. Accepts HTTP Basic or the form fields; answers in the shape the standard fixes. */
  @Public() @Throttle({ default: { limit: 30, ttl: 60_000 } }) @Post('token')
  async token(@Body() d: TokenDto, @Headers('authorization') header: string | undefined, @Res() res: Response) {
    res.set('Cache-Control', 'no-store');
    if (d.grant_type !== 'client_credentials') return res.status(400).json({ error: 'unsupported_grant_type' });
    const basic = header?.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString().split(':') : null;
    const t = await this.svc.token(basic?.[0] ?? d.client_id ?? '', basic?.[1] ?? d.client_secret ?? '');
    if (!t) return res.status(401).set('WWW-Authenticate', 'Basic').json({ error: 'invalid_client' });
    return res.status(200).json(t);
  }
}

@Module({ controllers: [ClientsController, TokenController], providers: [ClientsService] })
export class ClientsModule {}
