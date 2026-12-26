import { Body, Controller, Delete, Get, HttpCode, Inject, Injectable, Logger, Module, Post, Put, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsEmail, IsString, IsUrl, MaxLength, MinLength } from 'class-validator';
import type { Request, Response } from 'express';
import * as oidc from 'openid-client';
import { AuditService } from '../audit/audit.service.js';
import { decrypt, encrypt } from '../common/crypto.js';
import { AppError, invalid, notFound } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import type { IdentityProvider } from '../generated/prisma/client.js';
import { COOKIE, OtpDto, refreshCookie } from './auth.controller.js';
import { AuthService, type OrgPrincipal } from './auth.service.js';
import { Allow, OrgCaller, Public } from './guard.js';

export class SsoDto extends OtpDto {
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['https', 'http'] }) @MaxLength(300) issuer: string;
  @IsString() @MinLength(1) @MaxLength(300) clientId: string;
  @IsString() @MinLength(1) @MaxLength(1000) clientSecret: string;
  @IsBoolean() required: boolean;
}
export class SsoStartDto {
  @IsEmail() email: string;
}
const STATE_COOKIE = 'treasury_sso';
const STATE_MS = 10 * 60_000;
interface State { org: string; state: string; nonce: string; verifier: string; until: number }
/** Reaches the login page as a code, which holds the wording. */
class SsoError extends Error { constructor(readonly code: 'FAILED' | 'NO_ACCOUNT' | 'SETUP_FIRST') { super(code); } }

/**
 * Single sign-on through OpenID Connect, one identity provider per institution. It replaces the password only. The
 * person's own authenticator is still needed, because whoever runs the identity provider could otherwise sign in as both
 * the treasurer and the approver.
 */
@Injectable()
export class SsoService {
  private readonly log = new Logger(SsoService.name);
  constructor(private readonly db: PrismaService, private readonly auth: AuthService, private readonly audit: AuditService, @Inject(ENV) private readonly env: Env) {}
  get callback() { return `${this.env.WEB_ORIGIN}/api/v1/auth/sso/callback`; }

  async settings(p: OrgPrincipal) {
    const i = await this.db.identityProvider.findUnique({ where: { organizationId: p.organizationId }, omit: { clientSecretEnc: true } });
    return { provider: i, callbackUrl: this.callback };
  }

  async save(p: OrgPrincipal, d: SsoDto) {
    await this.auth.stepUp(p, d.otp);
    const issuer = this.allowed(d.issuer);
    const config = await this.discover(issuer, d.clientId, d.clientSecret).catch((e: Error) => {
      this.log.warn(`Discovery at ${new URL(issuer).hostname} failed: ${e.message}`);
      throw invalid('The identity provider did not answer as expected at this address', 'SSO_DISCOVERY_FAILED');
    });
    const data = { issuer: config.serverMetadata().issuer, clientId: d.clientId, clientSecretEnc: encrypt(d.clientSecret, this.env.MASTER_KEY, `sso:${p.organizationId}`), required: d.required };
    await this.db.$transaction(async (tx) => {
      const old = await tx.identityProvider.findUnique({ where: { organizationId: p.organizationId } });
      // IDs from another provider mean nothing here, so people are matched again by email.
      if (old && old.issuer !== data.issuer) await tx.user.updateMany({ where: { organizationId: p.organizationId }, data: { ssoSubject: null } });
      await tx.identityProvider.upsert({ where: { organizationId: p.organizationId }, create: { ...data, organizationId: p.organizationId }, update: data });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'sso.configured', entityType: 'IdentityProvider', entityId: p.organizationId, data: { issuer: data.issuer, required: d.required }, ip: p.ip });
    });
    return this.settings(p);
  }

  async remove(p: OrgPrincipal) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.identityProvider.deleteMany({ where: { organizationId: p.organizationId } });
      if (!count) throw notFound('Single sign-on');
      await tx.user.updateMany({ where: { organizationId: p.organizationId }, data: { ssoSubject: null } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'sso.removed', entityType: 'IdentityProvider', entityId: p.organizationId, ip: p.ip });
    });
  }

  async start(email: string) {
    const user = await this.db.user.findUnique({ where: { email: email.toLowerCase() }, include: { organization: { include: { identity: true } } } });
    const provider = user?.organization?.identity;
    if (!provider) throw invalid('Single sign-on is not set up for this email', 'SSO_NOT_AVAILABLE');
    const config = await this.open(provider);
    const s: State = { org: provider.organizationId, state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier(), until: Date.now() + STATE_MS };
    const url = oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.callback, scope: 'openid email', state: s.state, nonce: s.nonce, login_hint: user.email,
      code_challenge: await oidc.calculatePKCECodeChallenge(s.verifier), code_challenge_method: 'S256',
    });
    return { url: url.href, cookie: encrypt(JSON.stringify(s), this.env.MASTER_KEY, 'sso-state') };
  }

  async finish(query: string, cookie: string | undefined, meta: { ip?: string; userAgent?: string }) {
    if (!cookie) throw new SsoError('FAILED');
    const s = JSON.parse(decrypt(cookie, this.env.MASTER_KEY, 'sso-state')) as State;
    const provider = await this.db.identityProvider.findUnique({ where: { organizationId: s.org } });
    if (!provider || s.until < Date.now()) throw new SsoError('FAILED');
    // Checks state, nonce, PKCE, signature, issuer, audience and expiry.
    const tokens = await oidc.authorizationCodeGrant(await this.open(provider), new URL(`${this.callback}?${query}`), { expectedState: s.state, expectedNonce: s.nonce, pkceCodeVerifier: s.verifier, idTokenExpected: true });
    const claims = tokens.claims()!;
    const user = await this.identify(provider.organizationId, claims);
    if (!user || user.status !== 'ACTIVE') throw new SsoError('NO_ACCOUNT');
    // The authenticator is first set up after an invitation or recovery, which another person approved.
    if (!user.mfaEnabledAt) throw new SsoError('SETUP_FIRST');
    return this.auth.openSession(user, meta, false);
  }

  /** By the provider's permanent ID. The first time, by email within this institution only. */
  private async identify(organizationId: string, c: oidc.IDToken) {
    const known = await this.db.user.findUnique({ where: { organizationId_ssoSubject: { organizationId, ssoSubject: c.sub } } });
    if (known) return known;
    if (typeof c.email !== 'string' || c.email_verified === false) return null;
    const user = await this.db.user.findFirst({ where: { organizationId, email: c.email.toLowerCase(), ssoSubject: null } });
    return user && this.db.user.update({ where: { id: user.id }, data: { ssoSubject: c.sub } });
  }

  /** The server calls this address, so only identity providers the operator has listed are accepted. */
  private allowed(issuer: string) {
    const u = new URL(issuer);
    const listed = this.env.OIDC_ISSUER_HOSTS.some((h) => (h.startsWith('.') ? u.hostname.endsWith(h) : u.hostname === h));
    if (!listed) throw invalid('This identity provider is not on the platform\'s list. Ask the platform operator to add it.', 'SSO_ISSUER_NOT_ALLOWED');
    if (u.protocol !== 'https:' && !this.isLocal(u)) throw invalid('The address must start with https://');
    return u.href;
  }
  private isLocal(u: URL) { return this.env.APP_ENV === 'sandbox' && u.hostname === '127.0.0.1'; }

  private open(i: IdentityProvider) {
    return this.discover(this.allowed(i.issuer), i.clientId, decrypt(i.clientSecretEnc, this.env.MASTER_KEY, `sso:${i.organizationId}`));
  }
  private discover(issuer: string, clientId: string, secret: string) {
    const url = new URL(issuer);
    return oidc.discovery(url, clientId, secret, undefined, { timeout: 10, execute: this.isLocal(url) ? [oidc.allowInsecureRequests] : [] });
  }
}

@ApiTags('organizations') @ApiBearerAuth()
@Controller('organizations/me/sso')
export class SsoSettingsController {
  constructor(private readonly svc: SsoService) {}
  @Allow('members:manage') @Get() get(@OrgCaller() p: OrgPrincipal) { return this.svc.settings(p); }
  @Allow('members:manage') @Put() save(@OrgCaller() p: OrgPrincipal, @Body() d: SsoDto) { return this.svc.save(p, d); }
  @Allow('members:manage') @HttpCode(204) @Delete() remove(@OrgCaller() p: OrgPrincipal) { return this.svc.remove(p); }
}

@ApiTags('auth')
@Controller('auth/sso')
export class SsoController {
  private readonly log = new Logger('SSO');
  constructor(private readonly svc: SsoService, @Inject(ENV) private readonly env: Env) {}

  @Public() @Throttle({ default: { limit: 10, ttl: 60_000 } }) @HttpCode(200) @Post('start')
  async start(@Body() d: SsoStartDto, @Res({ passthrough: true }) res: Response) {
    const { url, cookie } = await this.svc.start(d.email);
    // Lax, because the identity provider sends the browser back here from its own site.
    res.cookie(STATE_COOKIE, cookie, { ...refreshCookie(this.env), sameSite: 'lax', maxAge: STATE_MS });
    return { url };
  }

  @Public() @ApiExcludeEndpoint() @Throttle({ default: { limit: 20, ttl: 60_000 } }) @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response) {
    const cookies = req.cookies as Record<string, string | undefined>;
    res.clearCookie(STATE_COOKIE, { ...refreshCookie(this.env), sameSite: 'lax', maxAge: undefined });
    try {
      const { refresh } = await this.svc.finish(req.originalUrl.split('?')[1] ?? '', cookies[STATE_COOKIE], { ip: req.ip, userAgent: req.headers['user-agent'] });
      res.cookie(COOKIE, refresh, refreshCookie(this.env)).redirect(302, `${this.env.WEB_ORIGIN}/login`);
    } catch (e) {
      if (e instanceof AppError) throw e;
      const code = e instanceof SsoError ? e.code : 'FAILED';
      this.log.warn(`Sign-on failed: ${code} ${e instanceof SsoError ? '' : (e as { code?: string }).code ?? (e as Error).name}`);
      res.redirect(302, `${this.env.WEB_ORIGIN}/login#sso=${code}`);
    }
  }
}

@Module({ controllers: [SsoSettingsController, SsoController], providers: [SsoService] })
export class SsoModule {}
