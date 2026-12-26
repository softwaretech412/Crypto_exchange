import { Body, Controller, Get, HttpCode, Inject, Injectable, Module, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsIn } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import { OtpDto } from '../auth/auth.controller.js';
import { AuthService, type OrgPrincipal, type Principal } from '../auth/auth.service.js';
import { Allow, Caller, OrgCaller } from '../auth/guard.js';
import { ORG_ROLES } from '../auth/permissions.js';
import { issueRecovery } from '../auth/recovery.js';
import { newToken, sha256 } from '../common/crypto.js';
import { conflict, forbidden, notFound } from '../common/errors.js';
import { Text } from '../common/validation.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import type { AccessRequest, User, UserRole } from '../generated/prisma/client.js';
import { MailerService } from '../mail/mailer.service.js';

export class InviteDto {
  @IsEmail() email: string;
  @Text(2, 100) fullName: string;
  @IsIn(ORG_ROLES) role: (typeof ORG_ROLES)[number];
}
export class AccessDecisionDto extends OtpDto {
  @IsIn(['APPROVE', 'REJECT']) decision: 'APPROVE' | 'REJECT';
}
export class StaffAccessDecisionDto extends AccessDecisionDto {
  /** Kept in the staff audit trail. */
  @Text(10, 2000) note: string;
}
export class RecoveryDto extends OtpDto {
  @IsEmail() email: string;
  /** How the person's identity was checked. Kept in the staff audit trail. */
  @Text(10, 2000) note: string;
}

const DAY = 86_400_000;
const INVITE_MS = 3 * DAY;
const VALID_MS = { INVITATION: 7 * DAY, RECOVERY: DAY };
/** Those who may approve a new member. Everyone who can hold these roles was approved by a second person too. */
const DECIDERS: UserRole[] = ['ORG_ADMIN', 'APPROVER'];
/** An auditor only reads, so adding one gives nobody any power. */
const needsSecondPerson = (role: UserRole) => role !== 'AUDITOR';
const ROLE: Record<string, string> = { ORG_ADMIN: 'administrator', TREASURER: 'treasurer', APPROVER: 'approver', ORG_COMPLIANCE: 'compliance officer', AUDITOR: 'auditor' };

/**
 * New members who hold any power, and account recoveries, take two people. Otherwise one administrator could invent a
 * treasurer and an approver, and pay themselves.
 */
@Injectable()
export class AccessService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly auth: AuthService, private readonly mailer: MailerService, @Inject(ENV) private readonly env: Env) {}

  // ---------------------------------------------------------------- institution

  async invite(p: OrgPrincipal, d: InviteDto) {
    const email = d.email.toLowerCase();
    const person = { organizationId: p.organizationId, email, fullName: d.fullName, role: d.role };
    if (await this.db.user.findUnique({ where: { email } })) throw conflict('ALREADY_EXISTS', 'Someone with this email already has an account');
    if (!needsSecondPerson(d.role)) {
      const user = await this.db.$transaction(async (tx) => {
        const u = await tx.user.create({ data: person });
        await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'member.invited', entityType: 'User', entityId: u.id, data: { role: d.role }, ip: p.ip });
        return u;
      });
      return { status: 'INVITED' as const, ...(await this.sendInvitation(user, p)) };
    }
    if (await this.db.accessRequest.findFirst({ where: { organizationId: p.organizationId, email, kind: 'INVITATION', status: 'PENDING', expiresAt: { gt: new Date() } } })) throw conflict('ALREADY_REQUESTED', 'An invitation for this person is already waiting for approval');
    const platformDecides = !(await this.hasDecider(p.organizationId, p.userId));
    await this.db.$transaction(async (tx) => {
      const r = await tx.accessRequest.create({ data: { ...person, kind: 'INVITATION', requestedById: p.userId, expiresAt: new Date(Date.now() + VALID_MS.INVITATION) } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'member.requested', entityType: 'AccessRequest', entityId: r.id, data: { role: d.role, email }, ip: p.ip });
    });
    return { status: 'WAITING_FOR_APPROVAL' as const, decidedBy: platformDecides ? ('PLATFORM' as const) : ('INSTITUTION' as const) };
  }

  async pending(p: OrgPrincipal) {
    const rows = await this.db.accessRequest.findMany({ where: { organizationId: p.organizationId, kind: 'INVITATION', status: 'PENDING', expiresAt: { gt: new Date() } }, include: { requestedBy: { select: { id: true, fullName: true } } }, omit: { note: true }, orderBy: { createdAt: 'asc' } });
    return Promise.all(rows.map(async (r) => ({ ...r, decidedBy: (await this.hasDecider(p.organizationId, r.requestedById)) ? 'INSTITUTION' : 'PLATFORM' })));
  }

  async decide(p: OrgPrincipal, id: string, d: AccessDecisionDto) {
    const r = await this.db.accessRequest.findFirst({ where: { id, organizationId: p.organizationId, kind: 'INVITATION' } });
    if (!r) throw notFound('Request');
    return this.settle(p, r, d);
  }

  async withdraw(p: OrgPrincipal, id: string) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.accessRequest.updateMany({ where: { id, organizationId: p.organizationId, kind: 'INVITATION', status: 'PENDING' }, data: { status: 'CANCELLED' } });
      if (!count) throw notFound('Open request');
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'member.request_withdrawn', entityType: 'AccessRequest', entityId: id, ip: p.ip });
    });
  }

  /** A fresh link for someone who was invited but has not joined. It replaces the previous one. */
  async resend(p: OrgPrincipal, userId: string) {
    const user = await this.db.user.findFirst({ where: { id: userId, organizationId: p.organizationId, status: 'INVITED' } });
    if (!user) throw notFound('Open invitation');
    return this.sendInvitation(user, p);
  }

  // ---------------------------------------------------------------- platform staff

  /** Staff ask for a link for someone whose identity they have checked by other means. A colleague decides. */
  async requestRecovery(p: Principal, d: RecoveryDto) {
    await this.auth.stepUp(p, d.otp);
    const user = await this.db.user.findUnique({ where: { email: d.email.toLowerCase() }, include: { organization: true } });
    if (!user) throw notFound('User');
    if (user.id === p.userId) throw forbidden('Someone else must recover your account');
    if (user.status !== 'ACTIVE') throw conflict('NOT_ACTIVE', 'Only an active account can be recovered');
    return this.db.$transaction(async (tx) => {
      // A newer request replaces an older one for the same person.
      await tx.accessRequest.updateMany({ where: { userId: user.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
      const r = await tx.accessRequest.create({ data: { kind: 'RECOVERY', organizationId: user.organizationId, userId: user.id, email: user.email, fullName: user.fullName, role: user.role, note: d.note, requestedById: p.userId, expiresAt: new Date(Date.now() + VALID_MS.RECOVERY) } });
      await this.audit.staffNote(tx, p, 'User', user.id, 'RECOVERY_REQUESTED', d.note);
      return { id: r.id, fullName: user.fullName, role: user.role, institution: user.organization?.legalName ?? null };
    });
  }

  /** Recoveries, and invitations from institutions that have nobody else who could decide. */
  async queue() {
    const rows = await this.db.accessRequest.findMany({ where: { status: 'PENDING', expiresAt: { gt: new Date() } }, include: { requestedBy: { select: { id: true, fullName: true } }, organization: { select: { legalName: true, status: true } } }, orderBy: { createdAt: 'asc' } });
    const ours = await Promise.all(rows.map(async (r) => r.kind === 'RECOVERY' || !(await this.hasDecider(r.organizationId!, r.requestedById))));
    return rows.filter((_, i) => ours[i]);
  }

  async decideAsStaff(p: Principal, id: string, d: StaffAccessDecisionDto) {
    const r = await this.db.accessRequest.findUnique({ where: { id } });
    if (!r) throw notFound('Request');
    if (r.kind === 'INVITATION' && (await this.hasDecider(r.organizationId!, r.requestedById))) throw conflict('INSTITUTION_DECIDES', 'The institution has its own second person for this now');
    return this.settle(p, r, d, d.note);
  }

  // ---------------------------------------------------------------- shared

  private async settle(p: Principal, r: AccessRequest, d: AccessDecisionDto, note?: string) {
    if (r.requestedById === p.userId) throw forbidden('You asked for this, so someone else must decide', 'SEPARATION_OF_DUTIES');
    if (r.userId === p.userId) throw forbidden('You cannot decide on your own account', 'SEPARATION_OF_DUTIES');
    if (r.status !== 'PENDING' || r.expiresAt < new Date()) throw conflict('ALREADY_DECIDED', 'This request was already decided or has expired');
    await this.auth.stepUp(p, d.otp);
    const approved = d.decision === 'APPROVE';
    const result = await this.db.$transaction(async (tx) => {
      // The person who asked must still be there: a request from someone since removed is not worth an approval.
      const { count } = await tx.accessRequest.updateMany({
        where: { id: r.id, status: 'PENDING', expiresAt: { gt: new Date() }, ...(approved && { requestedBy: { status: 'ACTIVE' } }) },
        data: { status: approved ? 'APPROVED' : 'REJECTED', decidedById: p.userId, decidedAt: new Date() },
      });
      if (!count) throw conflict('ALREADY_DECIDED', 'This request was already decided, or the person who made it no longer has access');
      if (note) await this.audit.staffNote(tx, p, 'AccessRequest', r.id, d.decision, note);
      if (r.kind === 'RECOVERY') {
        if (!approved) return null;
        const user = await tx.user.findUniqueOrThrow({ where: { id: r.userId! }, include: { organization: true } });
        return { user, link: await issueRecovery(tx, this.audit, user, p.userId, p.ip) };
      }
      const user = approved ? await tx.user.create({ data: { organizationId: r.organizationId, email: r.email, fullName: r.fullName, role: r.role }, include: { organization: true } }) : null;
      await this.audit.record(tx, { organizationId: r.organizationId, actorId: p.userId, action: approved ? 'member.approved' : 'member.rejected', entityType: 'AccessRequest', entityId: r.id, data: { role: r.role, email: r.email }, ip: p.ip });
      return user && { user, link: null };
    });
    if (!result) return { status: 'REJECTED' as const };
    const { user, link } = result;
    if (link) return { status: 'APPROVED' as const, fullName: user.fullName, role: user.role, institution: user.organization?.legalName ?? null, expiresAt: link.expiresAt, ...(await this.deliver(user, 'recover', link.token)) };
    // Without email the administrator collects the link, never the approver: with it, an approver could become the treasurer.
    if (!this.mailer.enabled) return { status: 'APPROVED' as const, emailed: false };
    return { status: 'APPROVED' as const, emailed: await this.sendInvitation(user, p).then(() => true, () => false) };
  }

  /** Without a mail server the link is returned once, to be passed on by hand. Only its hash is ever stored. */
  private async sendInvitation(user: User, by: Principal) {
    const token = newToken();
    const expiresAt = new Date(Date.now() + INVITE_MS);
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({ where: { id: user.id, status: 'INVITED' }, data: { inviteTokenHash: sha256(token), inviteExpiresAt: expiresAt } });
      if (!count) throw conflict('STATE_CHANGED', 'This person already joined or was removed');
      await this.audit.record(tx, { organizationId: user.organizationId, actorId: by.userId, action: 'member.link_created', entityType: 'User', entityId: user.id, ip: by.ip });
    });
    if (!this.mailer.enabled) return { emailed: false, inviteToken: token, expiresAt };
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: user.organizationId! } });
    await this.mailer.send(user.email, `Your invitation to ${org.legalName}`, `Hello ${user.fullName},\n\n${org.legalName} invited you to its treasury platform as ${ROLE[user.role]}.\n\nOpen this link to choose a password:\n${this.env.WEB_ORIGIN}/invite#${token}\n\nIt works once, until ${stamp(expiresAt)}. If you did not expect this, ignore it and tell ${org.legalName}.`);
    return { emailed: true, expiresAt };
  }

  /** If the mail server refuses, the link is handed to the second person instead: it was approved and it expires soon. */
  private async deliver(user: User, page: 'recover', token: string) {
    const text = `Hello ${user.fullName},\n\nPlatform support checked your identity and approved the recovery of your account.\n\nOpen this link to choose a new password:\n${this.env.WEB_ORIGIN}/${page}#${token}\n\nIt works once, for one hour. If you did not ask for this, do not open it and call platform support now.`;
    const emailed = this.mailer.enabled && (await this.mailer.send(user.email, 'Recover your account', text).then(() => true, () => false));
    return emailed ? { emailed } : { emailed, recoveryToken: token };
  }

  /** Someone other than the requester who could decide inside the institution. */
  private async hasDecider(organizationId: string, requesterId: string) {
    return !!(await this.db.user.findFirst({ where: { organizationId, id: { not: requesterId }, status: 'ACTIVE', role: { in: DECIDERS }, mfaEnabledAt: { not: null } }, select: { id: true } }));
  }
}
const stamp = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

@ApiTags('organizations') @ApiBearerAuth()
@Controller('organizations/me')
export class MembersController {
  constructor(private readonly svc: AccessService) {}
  /** Auditors are invited at once. Every other role waits for a second person. */
  @Allow('members:manage') @Post('members') invite(@OrgCaller() p: OrgPrincipal, @Body() d: InviteDto) { return this.svc.invite(p, d); }
  @Allow('members:manage') @Post('members/:id/invitation') resend(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.resend(p, id); }
  @Allow('org:read') @Get('access-requests') pending(@OrgCaller() p: OrgPrincipal) { return this.svc.pending(p); }
  @Allow('members:approve') @HttpCode(200) @Post('access-requests/:id/decision') decide(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() d: AccessDecisionDto) { return this.svc.decide(p, id, d); }
  @Allow('members:manage') @HttpCode(204) @Post('access-requests/:id/withdraw') withdraw(@OrgCaller() p: OrgPrincipal, @Param('id', ParseUUIDPipe) id: string) { return this.svc.withdraw(p, id); }
}

@ApiTags('platform staff') @ApiBearerAuth()
@Controller('staff')
export class StaffAccessController {
  constructor(private readonly svc: AccessService) {}
  /** Asks for a recovery. Nothing is created until a colleague approves it. */
  @Allow('staff:compliance') @Post('recovery') recovery(@Caller() p: Principal, @Body() d: RecoveryDto) { return this.svc.requestRecovery(p, d); }
  @Allow('staff:access') @Get('access-requests') queue() { return this.svc.queue(); }
  @Allow('staff:access') @HttpCode(200) @Post('access-requests/:id/decision') decide(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: StaffAccessDecisionDto) { return this.svc.decideAsStaff(p, id, d); }
}

@Module({ controllers: [MembersController, StaffAccessController], providers: [AccessService] })
export class AccessModule {}
