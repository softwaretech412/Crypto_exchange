import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppError, forbidden } from '../common/errors.js';
import { AuthService, type OrgPrincipal, type Principal } from './auth.service.js';
import type { Permission } from './permissions.js';

export const Public = () => SetMetadata('public', true);
export const MfaExempt = () => SetMetadata('mfaExempt', true);
export const Allow = (permission: Permission) => SetMetadata('permission', permission);

type AuthedRequest = Request & { principal?: Principal };
export const Caller = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().principal);
/** The caller, guaranteed to belong to an institution. */
export const OrgCaller = createParamDecorator((_: unknown, ctx: ExecutionContext): OrgPrincipal => {
  const p = ctx.switchToHttp().getRequest<AuthedRequest>().principal;
  if (!p?.organizationId) throw forbidden('Institution users only');
  return p as OrgPrincipal;
});

/** Denies by default: a route without @Public or @Allow is unreachable. */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly auth: AuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true; // The gateway authenticates its own handshake.
    const meta = <T>(key: string) => this.reflector.getAllAndOverride<T | undefined>(key, [ctx.getHandler(), ctx.getClass()]);
    if (meta<boolean>('public')) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme !== 'Bearer' || !token) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
    const principal = { ...(await this.auth.authenticate(token)), ip: req.ip };
    if (!principal.mfa && !meta<boolean>('mfaExempt')) throw forbidden('Set up your authenticator app first', 'MFA_ENROLMENT_REQUIRED');
    const needed = meta<Permission>('permission');
    if (!needed || !principal.permissions.includes(needed)) throw forbidden(principal.isClient ? 'This client was not given that permission' : 'Your role does not allow this');
    if (principal.isClient && req.method !== 'GET') throw forbidden('Software clients can only read');
    if (principal.heldUntil && needed !== 'self' && req.method !== 'GET') throw forbidden(`This account was recovered recently, so it can only view until ${principal.heldUntil.toISOString().slice(0, 16).replace('T', ' ')} UTC`, 'RECOVERY_HOLD');
    req.principal = principal;
    return true;
  }
}
