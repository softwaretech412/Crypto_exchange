import { Controller, Get, Header, Inject, Injectable, Module, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsNumberString, IsOptional } from 'class-validator';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import type { OrgPrincipal, Principal } from '../auth/auth.service.js';
import { Allow, Caller, OrgCaller } from '../auth/guard.js';
import { invalid } from '../common/errors.js';
import { toWire } from '../common/serialize.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';

export class PeriodQuery {
  /** First day, UTC. */
  @IsDateString({ strict: true }) from: string;
  /** Last day, UTC, inclusive. */
  @IsDateString({ strict: true }) to: string;
}
export class AuditQuery {
  @IsOptional() @IsNumberString({ no_symbols: true }) before?: string;
}
const MAX_ROWS = 50_000;

export function csv(headers: string[], rows: unknown[][]): string {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(toWire(v));
    // Stops spreadsheets from running text as a formula. Plain negative numbers are left alone.
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return [headers, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

@Injectable()
export class ReportsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, @Inject(ENV) private readonly env: Env) {}

  async transactions(p: OrgPrincipal, q: PeriodQuery) {
    const rows = await this.db.transaction.findMany({ where: { organizationId: p.organizationId, createdAt: period(q) }, include: { sourceAccount: true, counterparty: true, initiatedBy: true, approvals: { where: { approved: true }, include: { user: true } } }, orderBy: { createdAt: 'asc' }, take: MAX_ROWS + 1 });
    limit(rows);
    return csv(
      ['reference', 'environment', 'created_at', 'type', 'status', 'asset', 'amount', 'usd_value', 'source_account', 'counterparty', 'country', 'purpose', 'initiated_by', 'approved_by', 'provider', 'provider_ref', 'chain_tx', 'settled_at', 'reconciled_at', 'returned_at'],
      rows.map((t) => [t.reference, this.env.APP_ENV, t.createdAt, t.kind, t.status, t.asset, t.amount, t.usdValue, t.sourceAccount.label, t.counterparty?.name ?? `Own account: ${(t.destination as { name: string }).name}`, t.counterparty?.country, t.purpose, t.initiatedBy.fullName, t.approvals.map((a) => a.user.fullName).join('; '), t.provider, t.providerRef, t.chainTxHash, t.settledAt, t.reconciledAt, t.returnedAt]),
    );
  }
  async ledger(p: OrgPrincipal, q: PeriodQuery) {
    const rows = await this.db.journalLine.findMany({ where: { entry: { organizationId: p.organizationId, createdAt: period(q) } }, include: { entry: { include: { transaction: { select: { reference: true } } } } }, orderBy: { id: 'asc' }, take: MAX_ROWS + 1 });
    limit(rows);
    return csv(['posted_at', 'entry_id', 'entry_type', 'reference', 'account', 'asset', 'debit', 'credit'], rows.map((l) => [l.entry.createdAt, l.entryId, l.entry.kind, l.entry.transaction.reference, l.account, l.asset, l.amount.gt(0) ? l.amount : '', l.amount.lt(0) ? l.amount.neg() : '']));
  }
  async deposits(q: PeriodQuery, p?: OrgPrincipal) {
    const rows = await this.db.deposit.findMany({ where: { occurredAt: period(q), ...(p ? { organizationId: p.organizationId } : { OR: [{ usdValue: { gte: this.env.REPORTING_THRESHOLD_USD } }, { alerts: { some: {} } }] }) }, include: { alerts: !p, account: { select: { label: true, network: true } }, organization: { select: { legalName: true } } }, orderBy: { occurredAt: 'asc' }, take: MAX_ROWS + 1 });
    limit(rows);
    return csv(['occurred_at', 'institution', 'account', 'network', 'asset', 'amount', 'usd_value', 'own_payment_returned', 'sender', 'description', 'source', 'source_ref', ...(p ? [] : ['alerts'])], rows.map((d) => [d.occurredAt, d.organization.legalName, d.account.label, d.account.network, d.asset, d.amount, d.usdValue, d.isReturn ? 'yes' : 'no', d.sender, d.description, d.source, d.externalId, ...(p ? [] : [d.alerts.map((a) => `${a.rule}:${a.status}`).join('; ')])]));
  }
  /** Data to support a filing. The platform does not file anything. */
  async threshold(q: PeriodQuery) {
    const rows = await this.db.transaction.findMany({ where: { createdAt: period(q), OR: [{ usdValue: { gte: this.env.REPORTING_THRESHOLD_USD } }, { alerts: { some: {} } }] }, include: { organization: true, counterparty: true, alerts: true }, orderBy: { createdAt: 'asc' }, take: MAX_ROWS + 1 });
    limit(rows);
    return csv(['reference', 'created_at', 'institution', 'registration', 'country', 'type', 'asset', 'amount', 'usd_value', 'counterparty', 'counterparty_country', 'status', 'risk_score', 'alerts'],
      rows.map((t) => [t.reference, t.createdAt, t.organization.legalName, t.organization.registrationNumber, t.organization.country, t.kind, t.asset, t.amount, t.usdValue, t.counterparty?.name, t.counterparty?.country, t.status, t.riskScore, t.alerts.map((a) => `${a.rule}:${a.status}`).join('; ')]));
  }

  async auditLog(p: Principal, before?: string) {
    const rows = await this.db.auditLog.findMany({ where: { ...(p.organizationId && { organizationId: p.organizationId }), ...(before && { sequence: { lt: BigInt(before) } }) }, orderBy: { sequence: 'desc' }, take: 100 });
    const ids = [...new Set(rows.map((r) => r.actorId).filter((x): x is string => !!x))];
    const people = new Map((await this.db.user.findMany({ where: { id: { in: ids } } })).map((u) => [u.id, u]));
    return rows.map((r) => {
      const u = r.actorId ? people.get(r.actorId) : undefined;
      // Institutions see that the platform acted, not which employee.
      return { ...r, actorId: undefined, actor: !u ? 'System' : p.organizationId && !u.organizationId ? 'Platform staff' : u.fullName };
    });
  }
  verify() { return this.audit.verify(); }
}

function period(q: PeriodQuery) {
  const gte = new Date(`${q.from.slice(0, 10)}T00:00:00Z`);
  const lt = new Date(new Date(`${q.to.slice(0, 10)}T00:00:00Z`).getTime() + 86_400_000);
  if (gte >= lt) throw invalid('The start date must not be after the end date');
  return { gte, lt };
}
function limit(rows: unknown[]) {
  if (rows.length > MAX_ROWS) throw invalid(`More than ${MAX_ROWS.toLocaleString('en-US')} rows. Choose a shorter period.`, 'TOO_MANY_ROWS');
}
const CSV = 'text/csv; charset=utf-8';

@ApiTags('reports') @ApiBearerAuth()
@Controller()
export class ReportsController {
  constructor(private readonly svc: ReportsService) {}
  @Allow('reports:read') @Header('Content-Type', CSV) @Get('reports/transactions.csv') transactions(@OrgCaller() p: OrgPrincipal, @Query() q: PeriodQuery) { return this.svc.transactions(p, q); }
  @Allow('reports:read') @Header('Content-Type', CSV) @Get('reports/ledger.csv') ledger(@OrgCaller() p: OrgPrincipal, @Query() q: PeriodQuery) { return this.svc.ledger(p, q); }
  @Allow('reports:read') @Header('Content-Type', CSV) @Get('reports/deposits.csv') deposits(@OrgCaller() p: OrgPrincipal, @Query() q: PeriodQuery) { return this.svc.deposits(q, p); }
  /** Arrivals at or above the reporting threshold or with an alert, across all institutions. */
  @Allow('staff:compliance') @Header('Content-Type', CSV) @Get('staff/reports/deposits.csv') large(@Query() q: PeriodQuery) { return this.svc.deposits(q); }
  @Allow('staff:compliance') @Header('Content-Type', CSV) @Get('staff/reports/threshold.csv') threshold(@Query() q: PeriodQuery) { return this.svc.threshold(q); }
  @ApiTags('audit') @Allow('audit:read') @Get('audit') audit(@Caller() p: Principal, @Query() q: AuditQuery) { return this.svc.auditLog(p, q.before); }
  @ApiTags('audit') @Allow('audit:read') @Get('audit/verify') verify() { return this.svc.verify(); }
}

@Module({ imports: [AuditModule], controllers: [ReportsController], providers: [ReportsService] })
export class ReportsModule {}
