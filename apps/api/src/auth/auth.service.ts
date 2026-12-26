import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { hash, verify } from '@node-rs/argon2';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { base32, decrypt, encrypt, matchTotp, newToken, sha256 } from '../common/crypto.js';
import { AppError, conflict, forbidden, invalid } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import type { User, UserRole } from '../generated/prisma/client.js';
import { MailerService } from '../mail/mailer.service.js';
import { CLIENT_SCOPES, type Permission, ROLE_PERMISSIONS } from './permissions.js';
import { heldUntil, HOLD_MS } from './recovery.js';

export interface Principal {
  userId: string;
  sessionId: string;
  organizationId: string | null;
  permissions: readonly Permission[];
  /** Software, not a person. `userId` is then the client's ID. */
  isClient?: boolean;
  mfa: boolean;
  /** Read-only until then, because the account was just recovered. */
  heldUntil: Date | null;
  ip?: string;
}
/** A principal known to belong to an institution. */
export type OrgPrincipal = Principal & { organizationId: string };

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60_000;
const SESSION_MS = 12 * 3_600_000;
const ROTATION_GRACE_MS = 10_000;
const ACCESS_TTL_S = 15 * 60;
const badLogin = () => new AppError(401, 'INVALID_CREDENTIALS', 'Email, password or code is incorrect');
const expired = () => new AppError(401, 'SESSION_EXPIRED', 'Sign in again');

@Injectable()
export class AuthService {
  /** Verified when the email is unknown, so timing does not reveal which emails exist. */
  private readonly decoy = hash(newToken());

  constructor(
    private readonly db: PrismaService,
    private readonly jwt: JwtService,
    private readonly audit: AuditService,
    private readonly mailer: MailerService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async login(email: string, password: string, otp: string | undefined, meta: { ip?: string; userAgent?: string }) {
    const user = await this.db.user.findUnique({ where: { email: email.toLowerCase() } });
    const ok = await verify(user?.passwordHash ?? (await this.decoy), password);
    if (!user || !ok || user.status !== 'ACTIVE') {
      if (user) await this.recordFailure(user, meta.ip);
      throw badLogin();
    }
    if (user.lockedUntil && user.lockedUntil > new Date()) throw badLogin();
    if (user.mfaEnabledAt) {
      if (!otp) throw new AppError(401, 'MFA_REQUIRED', 'Enter the code from your authenticator app');
      if (!(await this.consumeOtp(user, otp))) {
        await this.recordFailure(user, meta.ip);
        throw badLogin();
      }
    }
    // Only once the authenticator exists: it is set up after the first password sign-in.
    if (user.mfaEnabledAt && user.organizationId && user.role !== 'ORG_ADMIN' && (await this.db.identityProvider.findFirst({ where: { organizationId: user.organizationId, required: true } })))
      throw forbidden('Your institution requires single sign-on. Use "Sign in with your institution".', 'SSO_REQUIRED');
    return this.openSession(user, meta, !!user.mfaEnabledAt);
  }

  /** Single sign-on proves who someone is at the institution. The authenticator is still asked for, by `verifyMfa`. */
  async openSession(user: User, meta: { ip?: string; userAgent?: string }, mfaVerified: boolean) {
    const refresh = newToken();
    const session = await this.db.$transaction(async (tx) => {
      if (mfaVerified) await this.signedIn(tx, user.id);
      else if (!user.mfaEnabledAt) await tx.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: null } });
      const s = await tx.session.create({
        data: { userId: user.id, refreshHash: sha256(refresh), mfaVerified, ip: meta.ip, userAgent: meta.userAgent?.slice(0, 300), expiresAt: new Date(Date.now() + SESSION_MS) },
      });
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: user.id, action: mfaVerified || !user.mfaEnabledAt ? 'auth.login' : 'auth.sso', entityType: 'Session', entityId: s.id, ip: meta.ip });
      return s;
    });
    return { refresh, ...this.issue(user, session.id, session.mfaVerified) };
  }

  /** Completes a single sign-on with the person's own authenticator. */
  async verifyMfa(p: Principal, otp: string) {
    await this.stepUp(p, otp);
    await this.db.$transaction(async (tx) => {
      await this.signedIn(tx, p.userId);
      await tx.session.update({ where: { id: p.sessionId }, data: { mfaVerified: true } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'auth.login', entityType: 'Session', entityId: p.sessionId, ip: p.ip });
    });
    return this.issue({ id: p.userId }, p.sessionId, true);
  }

  /** With both factors the person was not locked out after all, so an open recovery dies. */
  private async signedIn(tx: Tx, userId: string) {
    await tx.user.update({ where: { id: userId }, data: { failedLogins: 0, lockedUntil: null, recoveryTokenHash: null, recoveryExpiresAt: null } });
    await tx.accessRequest.updateMany({ where: { userId, kind: 'RECOVERY', status: 'PENDING' }, data: { status: 'CANCELLED' } });
  }

  /** Rotates the refresh token. A replayed old token means it was copied, so the session is revoked. */
  async refresh(token: string) {
    const h = sha256(token);
    const session = await this.db.session.findFirst({ where: { OR: [{ refreshHash: h }, { previousHash: h }] }, include: { user: true } });
    if (!session || session.revokedAt || session.expiresAt < new Date() || session.user.status !== 'ACTIVE') throw expired();
    if (session.refreshHash !== h) {
      // Two tabs refreshing together is normal; anything later is not.
      if (Date.now() - session.lastUsedAt.getTime() < ROTATION_GRACE_MS) throw conflict('REFRESH_RACE', 'Refresh already in progress');
      await this.db.$transaction(async (tx) => {
        await tx.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
        await this.audit.record(tx, { organizationId: session.user.organizationId, actorId: session.userId, action: 'auth.refresh_reuse_detected', entityType: 'Session', entityId: session.id });
      });
      throw expired();
    }
    const next = newToken();
    const { count } = await this.db.session.updateMany({ where: { id: session.id, refreshHash: h }, data: { refreshHash: sha256(next), previousHash: h, lastUsedAt: new Date() } });
    if (!count) throw conflict('REFRESH_RACE', 'Refresh already in progress');
    return { refresh: next, ...this.issue(session.user, session.id, session.mfaVerified) };
  }

  async logout(p: Principal) {
    await this.db.session.updateMany({ where: { id: p.sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
  }

  /** Checks the token and the live session, so revocation and role changes take effect at once. */
  async authenticate(token: string): Promise<Principal> {
    let claims: { sid?: string; cid?: string };
    try {
      claims = await this.jwt.verifyAsync<{ sid?: string; cid?: string }>(token);
    } catch {
      throw expired();
    }
    if (claims.cid) return this.authenticateClient(claims.cid);
    const { sid } = claims;
    if (!sid) throw expired();
    const s = await this.db.session.findUnique({ where: { id: sid }, include: { user: true } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || s.user.status !== 'ACTIVE') throw expired();
    return { userId: s.userId, sessionId: s.id, organizationId: s.user.organizationId, permissions: ROLE_PERMISSIONS[s.user.role], mfa: s.mfaVerified, heldUntil: heldUntil(s.user) };
  }

  /** Read again on every request, so a revoked client stops at once and not when its token runs out. */
  private async authenticateClient(id: string): Promise<Principal> {
    const c = await this.db.apiClient.findUnique({ where: { id } });
    if (!c || c.revokedAt || c.expiresAt < new Date()) throw new AppError(401, 'CLIENT_REVOKED', 'This client no longer has access');
    return { userId: c.id, sessionId: c.id, organizationId: c.organizationId, permissions: CLIENT_SCOPES.filter((x) => c.scopes.includes(x)), isClient: true, mfa: true, heldUntil: null };
  }
  issueClientToken(id: string) {
    return { access_token: this.jwt.sign({ sub: id, cid: id }), token_type: 'Bearer', expires_in: ACCESS_TTL_S };
  }

  async setupMfa(p: Principal) {
    const user = await this.db.user.findUniqueOrThrow({ where: { id: p.userId } });
    if (user.mfaEnabledAt) throw conflict('MFA_ALREADY_ENABLED', 'An authenticator is already set up');
    const secret = base32(randomBytes(20));
    await this.db.user.update({ where: { id: user.id }, data: { mfaSecretEnc: encrypt(secret, this.env.MASTER_KEY, user.id) } });
    const label = encodeURIComponent(`Treasury (${this.env.APP_ENV}):${user.email}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Treasury` };
  }

  async enableMfa(p: Principal, otp: string) {
    const user = await this.db.user.findUniqueOrThrow({ where: { id: p.userId } });
    if (user.mfaEnabledAt) throw conflict('MFA_ALREADY_ENABLED', 'An authenticator is already set up');
    if (!(await this.consumeOtp(user, otp))) throw invalid('That code is not correct', 'INVALID_OTP');
    await this.db.$transaction(async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { mfaEnabledAt: new Date() } });
      await tx.session.update({ where: { id: p.sessionId }, data: { mfaVerified: true } });
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: user.id, action: 'auth.mfa_enabled', entityType: 'User', entityId: user.id, ip: p.ip });
    });
    return this.issue(user, p.sessionId, true);
  }

  /** Fresh second factor for a sensitive action. Each code works once. */
  async stepUp(p: Principal, otp: string): Promise<void> {
    const user = await this.db.user.findUniqueOrThrow({ where: { id: p.userId } });
    if (user.lockedUntil && user.lockedUntil > new Date()) throw forbidden('Too many wrong codes. Try again later.', 'LOCKED');
    if (await this.consumeOtp(user, otp)) {
      if (user.failedLogins) await this.db.user.update({ where: { id: user.id }, data: { failedLogins: 0 } });
      return;
    }
    await this.recordFailure(user, p.ip);
    throw forbidden('That code is incorrect or already used. Wait for the next one.', 'INVALID_OTP');
  }

  async acceptInvite(token: string, password: string) {
    const passwordHash = await hash(password);
    await this.db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { inviteTokenHash: sha256(token) } });
      if (!user || user.status !== 'INVITED' || !user.inviteExpiresAt || user.inviteExpiresAt < new Date())
        throw invalid('This invitation is invalid or has expired', 'INVALID_INVITE');
      await tx.user.update({ where: { id: user.id }, data: { passwordHash, status: 'ACTIVE', inviteTokenHash: null, inviteExpiresAt: null } });
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: user.id, action: 'auth.invite_accepted', entityType: 'User', entityId: user.id });
    });
  }

  /** Sets a new password and removes the old authenticator. Signing in then starts with setting up a new one. */
  async recover(token: string, password: string, ip?: string) {
    const passwordHash = await hash(password);
    const user = await this.db.$transaction(async (tx) => {
      const h = sha256(token);
      const user = await tx.user.findUnique({ where: { recoveryTokenHash: h } });
      const { count } = await tx.user.updateMany({
        where: { recoveryTokenHash: h, recoveryExpiresAt: { gt: new Date() }, status: 'ACTIVE' },
        data: { passwordHash, recoveryTokenHash: null, recoveryExpiresAt: null, recoveredAt: new Date(), mfaSecretEnc: null, mfaEnabledAt: null, mfaLastStep: null, failedLogins: 0, lockedUntil: null },
      });
      if (!user || !count) throw invalid('This recovery link is invalid, used or expired', 'INVALID_RECOVERY');
      await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: user.id, action: 'auth.recovered', entityType: 'User', entityId: user.id, ip });
      return user;
    });
    const admins = user.organizationId ? await this.db.user.findMany({ where: { organizationId: user.organizationId, role: 'ORG_ADMIN', status: 'ACTIVE' } }) : [];
    const told = `The password and authenticator of ${user.fullName} (${user.email}) were just replaced with a recovery link. The account can only view for 24 hours.\n\nIf this was not expected, an administrator should disable the member under Settings now.`;
    for (const to of new Set([user.email, ...admins.map((a) => a.email)])) this.mailer.notify(to, 'An account was recovered', told);
  }

  async me(p: Principal) {
    const u = await this.db.user.findUniqueOrThrow({ where: { id: p.userId }, include: { organization: true } });
    // Everyone in the institution sees a recovery, so one that nobody asked for does not pass quietly.
    const recoveries = u.organizationId ? await this.db.user.findMany({ where: { organizationId: u.organizationId, status: 'ACTIVE', OR: [{ recoveryExpiresAt: { gt: new Date() } }, { recoveredAt: { gt: new Date(Date.now() - HOLD_MS) } }] }, select: { id: true, fullName: true, role: true } }) : [];
    return {
      heldUntil: p.heldUntil, recoveries,
      id: u.id, email: u.email, fullName: u.fullName, role: u.role, mfa: p.mfa, mfaSetUp: !!u.mfaEnabledAt, permissions: ROLE_PERMISSIONS[u.role],
      environment: this.env.APP_ENV,
      organization: u.organization && { id: u.organization.id, legalName: u.organization.legalName, status: u.organization.status },
    };
  }

  private issue(user: Pick<User, 'id'>, sid: string, mfa: boolean) {
    return { accessToken: this.jwt.sign({ sub: user.id, sid }), expiresIn: ACCESS_TTL_S, mfaEnrolled: mfa };
  }

  private async consumeOtp(user: User, otp: string): Promise<boolean> {
    if (!user.mfaSecretEnc) return false;
    const step = matchTotp(decrypt(user.mfaSecretEnc, this.env.MASTER_KEY, user.id), otp);
    if (step === null) return false;
    const { count } = await this.db.user.updateMany({
      where: { id: user.id, OR: [{ mfaLastStep: null }, { mfaLastStep: { lt: step } }] },
      data: { mfaLastStep: step },
    });
    return count === 1;
  }

  private async recordFailure(user: User, ip?: string) {
    await this.db.$transaction(async (tx) => {
      const u = await tx.user.update({ where: { id: user.id }, data: { failedLogins: { increment: 1 } } });
      const lock = u.failedLogins >= MAX_FAILURES;
      if (lock) await tx.user.update({ where: { id: user.id }, data: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } });
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: user.id, action: lock ? 'auth.locked' : 'auth.failed', entityType: 'User', entityId: user.id, ip });
    });
  }
}
