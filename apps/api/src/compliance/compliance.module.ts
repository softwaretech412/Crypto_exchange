import { Body, Controller, Get, HttpCode, Injectable, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsEmail, IsEnum, IsIn, IsOptional, IsUUID } from 'class-validator';
import { AuditService } from '../audit/audit.service.js';
import { OtpDto } from '../auth/auth.controller.js';
import { AuthService, type OrgPrincipal, type Principal } from '../auth/auth.service.js';
import { Allow, Caller, OrgCaller } from '../auth/guard.js';
import { conflict, invalid, notFound } from '../common/errors.js';
import { Text } from '../common/validation.js';
import { PrismaService } from '../database/prisma.service.js';
import { TransactionStatus } from '../generated/prisma/client.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { SettlementWorker } from '../transactions/settlement.worker.js';
import { TransactionsModule } from '../transactions/transactions.module.js';
import { TransactionsService } from '../transactions/transactions.service.js';

const FUND_CATEGORIES = ['OPERATING_REVENUE', 'CAPITAL_CONTRIBUTION', 'INVESTMENT_PROCEEDS', 'LOAN', 'ASSET_SALE', 'OTHER'] as const;

export class FundsDto {
  @IsUUID() accountId: string;
  @IsIn(FUND_CATEGORIES) category: string;
  @Text(20, 2000) description: string;
  /** Reference of the supporting document in your document store. */
  @Text(2, 200) documentRef: string;
}
export class RecoveryDto extends OtpDto {
  @IsEmail() email: string;
  /** How the person's identity was checked. Kept in the staff audit trail. */
  @Text(10, 2000) note: string;
}
export class DecisionDto extends OtpDto {
  @IsIn(['APPROVE', 'REJECT']) decision: 'APPROVE' | 'REJECT';
  /** Kept in the staff audit trail. */
  @Text(10, 2000) note: string;
}
export class OrgDecisionDto extends OtpDto {
  @IsIn(['APPROVED', 'REJECTED', 'SUSPENDED']) decision: 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  @Text(10, 2000) note: string;
  /** Shown to the institution. */
  @IsOptional() @Text(0, 500) messageToInstitution?: string;
}
export class AlertDto {
  @IsIn(['CLEARED', 'ESCALATED']) status: 'CLEARED' | 'ESCALATED';
  @Text(10, 2000) note: string;
}
export class NoteDto extends OtpDto {
  @Text(10, 2000) note: string;
}
export class QueueQuery {
  @IsOptional() @IsEnum(TransactionStatus) status?: TransactionStatus;
}
const FUNDS_VALID_MS = 365 * 86_400_000;

@Injectable()
export class ComplianceService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly auth: AuthService, private readonly transactions: TransactionsService, private readonly realtime: RealtimeGateway) {}

  // --- institution side ---
  funds(p: OrgPrincipal) {
    return this.db.sourceOfFunds.findMany({ where: { organizationId: p.organizationId }, omit: { reviewNote: true, reviewedById: true }, include: { account: { select: { label: true } } }, orderBy: { createdAt: 'desc' } });
  }
  async declareFunds(p: OrgPrincipal, d: FundsDto) {
    if (!(await this.db.financialAccount.findFirst({ where: { id: d.accountId, organizationId: p.organizationId } }))) throw notFound('Account');
    return this.db.$transaction(async (tx) => {
      const f = await tx.sourceOfFunds.create({ data: { ...d, organizationId: p.organizationId, createdById: p.userId } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'funds.declared', entityType: 'SourceOfFunds', entityId: f.id, data: { ...d }, ip: p.ip });
      return { id: f.id, status: f.status };
    });
  }

  // --- platform staff side ---
  organizations() {
    return this.db.organization.findMany({ include: { owners: true, _count: { select: { transactions: true, accounts: true } } }, orderBy: { createdAt: 'desc' } });
  }

  async decideOrganization(p: Principal, id: string, d: OrgDecisionDto) {
    const org = await this.db.organization.findUnique({ where: { id }, include: { owners: true } });
    if (!org) throw notFound('Institution');
    const from = d.decision === 'SUSPENDED' ? (['APPROVED'] as const) : (['PENDING_REVIEW', 'SUSPENDED'] as const);
    if (d.decision === 'APPROVED' && !org.owners.length) throw invalid('No beneficial owners are declared');
    await this.auth.stepUp(p, d.otp);
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.organization.updateMany({ where: { id, status: { in: [...from] } }, data: { status: d.decision, statusReason: d.messageToInstitution || null, reviewedById: p.userId, reviewedAt: new Date() } });
      if (!count) throw conflict('STATE_CHANGED', `An institution that is ${org.status} cannot become ${d.decision}`);
      await this.audit.record(tx, { organizationId: id, actorId: p.userId, action: `organization.${d.decision.toLowerCase()}`, entityType: 'Organization', entityId: id });
      await this.audit.staffNote(tx, p, 'Organization', id, d.decision, d.note);
    });
  }

  pendingFunds() {
    return this.db.sourceOfFunds.findMany({ where: { status: 'PENDING' }, include: { account: { select: { label: true, kind: true } }, organization: { select: { legalName: true } } }, orderBy: { createdAt: 'asc' } });
  }
  async decideFunds(p: Principal, id: string, d: DecisionDto) {
    const f = await this.db.sourceOfFunds.findUnique({ where: { id } });
    if (!f) throw notFound('Declaration');
    await this.auth.stepUp(p, d.otp);
    await this.db.$transaction(async (tx) => {
      const ok = d.decision === 'APPROVE';
      const { count } = await tx.sourceOfFunds.updateMany({ where: { id, status: 'PENDING' }, data: { status: ok ? 'APPROVED' : 'REJECTED', reviewNote: d.note, reviewedById: p.userId, reviewedAt: new Date(), validUntil: ok ? new Date(Date.now() + FUNDS_VALID_MS) : null } });
      if (!count) throw conflict('ALREADY_REVIEWED', 'Already reviewed');
      await this.audit.record(tx, { organizationId: f.organizationId, actorId: p.userId, action: ok ? 'funds.approved' : 'funds.rejected', entityType: 'SourceOfFunds', entityId: id });
      await this.audit.staffNote(tx, p, 'SourceOfFunds', id, d.decision, d.note);
    });
  }

  queue(status: TransactionStatus = 'COMPLIANCE_HOLD') {
    return this.db.transaction.findMany({
      where: { status }, orderBy: { createdAt: 'asc' }, take: 200, omit: { requestHash: true, idempotencyKey: true },
      include: { organization: { select: { legalName: true } }, counterparty: true, checks: { orderBy: { id: 'asc' } }, alerts: true, exceptions: true, initiatedBy: { select: { fullName: true } } },
    });
  }
  async decideHold(p: Principal, id: string, d: DecisionDto) {
    const t = await this.db.transaction.findUnique({ where: { id } });
    if (!t) throw notFound('Transaction');
    if (t.status !== 'COMPLIANCE_HOLD') throw conflict('NOT_ON_HOLD', 'This transaction is not on hold');
    await this.auth.stepUp(p, d.otp);
    const to = d.decision === 'APPROVE' ? 'PENDING_APPROVAL' : 'BLOCKED';
    await this.db.$transaction(async (tx) => {
      await this.transactions.move(tx, id, 'COMPLIANCE_HOLD', to, { actorId: p.userId, note: 'Compliance review completed', reason: to === 'BLOCKED' ? 'Blocked by compliance' : undefined });
      await this.audit.staffNote(tx, p, 'Transaction', id, d.decision, d.note);
    });
    this.realtime.transactionChanged(t.organizationId, id, to);
  }

  alerts() {
    return this.db.complianceAlert.findMany({ include: { transaction: { select: { reference: true, asset: true, amount: true, usdValue: true, status: true, organization: { select: { legalName: true } } } } }, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], take: 200 });
  }
  async decideAlert(p: Principal, id: string, d: AlertDto) {
    await this.db.$transaction(async (tx) => {
      const { count } = await tx.complianceAlert.updateMany({ where: { id, status: d.status === 'CLEARED' ? { in: ['OPEN', 'ESCALATED'] } : 'OPEN' }, data: { status: d.status, disposition: d.note, resolvedById: p.userId, resolvedAt: new Date() } });
      if (!count) throw conflict('STATE_CHANGED', 'This alert was already handled');
      await this.audit.staffNote(tx, p, 'ComplianceAlert', id, d.status, d.note);
    });
  }
}

@ApiTags('compliance') @ApiBearerAuth()
@Controller('compliance')
export class ComplianceController {
  constructor(private readonly svc: ComplianceService) {}
  @Allow('org:read') @Get('funds') funds(@OrgCaller() p: OrgPrincipal) { return this.svc.funds(p); }
  @Allow('kyb:manage') @Post('funds') declare(@OrgCaller() p: OrgPrincipal, @Body() d: FundsDto) { return this.svc.declareFunds(p, d); }
}

@ApiTags('platform staff') @ApiBearerAuth()
@Controller('staff')
export class StaffController {
  constructor(private readonly svc: ComplianceService, private readonly worker: SettlementWorker, private readonly auth: AuthService) {}
  @Allow('staff:read') @Get('organizations') organizations() { return this.svc.organizations(); }
  @Allow('staff:compliance') @HttpCode(204) @Post('organizations/:id/decision') organization(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: OrgDecisionDto) { return this.svc.decideOrganization(p, id, d); }
  @Allow('staff:compliance') @Get('funds') funds() { return this.svc.pendingFunds(); }
  @Allow('staff:compliance') @HttpCode(204) @Post('funds/:id/decision') fund(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: DecisionDto) { return this.svc.decideFunds(p, id, d); }
  @Allow('staff:compliance') @Get('transactions') queue(@Query() q: QueueQuery) { return this.svc.queue(q.status); }
  @Allow('staff:compliance') @HttpCode(204) @Post('transactions/:id/decision') hold(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: DecisionDto) { return this.svc.decideHold(p, id, d); }
  /** Closes a submission that the provider confirms it never received. */
  @Allow('staff:compliance') @HttpCode(204) @Post('transactions/:id/not-sent') async notSent(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: NoteDto) { await this.auth.stepUp(p, d.otp); await this.worker.markNotSent(p, id, d.note); }
  /** Closes a payment the bank returned after settlement, once the bank confirms the money is back. */
  @Allow('staff:compliance') @HttpCode(204) @Post('transactions/:id/returned') async returned(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: NoteDto) { await this.auth.stepUp(p, d.otp); await this.worker.closeReturned(p, id, d.note); }
  /** Returns a one-time link once. Only its hash is stored. */
  @Allow('staff:compliance') @Post('recovery') recovery(@Caller() p: Principal, @Body() d: RecoveryDto) { return this.auth.issueRecovery(p, d.email, d.otp, d.note); }
  @Allow('staff:compliance') @Get('alerts') alerts() { return this.svc.alerts(); }
  @Allow('staff:compliance') @HttpCode(204) @Post('alerts/:id/decision') alert(@Caller() p: Principal, @Param('id', ParseUUIDPipe) id: string, @Body() d: AlertDto) { return this.svc.decideAlert(p, id, d); }
}

@Module({ imports: [TransactionsModule], controllers: [ComplianceController, StaffController], providers: [ComplianceService] })
export class ComplianceModule {}
