import { Controller, Get, Header, Headers, Inject, Injectable, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';
import { AuditModule } from '../audit/audit.module.js';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../auth/guard.js';
import { sha256 } from '../common/crypto.js';
import { AppError, notFound } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import { MailerService } from '../mail/mailer.service.js';

const MIN = 60;
const HOUR = 3600;
const DAY_MS = 86_400_000;
const OPEN = ['INITIATED', 'COMPLIANCE_HOLD', 'PENDING_APPROVAL', 'AUTHORIZED', 'SUBMITTING', 'SUBMITTED', 'NEEDS_REVIEW', 'SETTLED'] as const;
const WATCHED = ['auth.locked', 'auth.refresh_reuse_detected', 'auth.recovery_issued'] as const;

export interface Snapshot {
  /** Per status: how many, and how long the oldest has been there in seconds. */
  transactions: Record<string, { count: number; oldest: number }>;
  openExceptions: number;
  staleAccounts: number;
  /** Seconds since the worker finished a round. Null if it never ran. */
  workerSilence: number | null;
  security: Record<string, number>;
}

/** Counts only. No names, amounts or addresses, because this leaves the platform. */
@Injectable()
export class OpsService {
  constructor(private readonly db: PrismaService) {}
  async snapshot(): Promise<Snapshot> {
    const [tx, openExceptions, stale, beat, events] = await Promise.all([
      this.db.$queryRaw<{ status: string; count: number; oldest: number }[]>`
        SELECT t."status"::text AS status, count(*)::int AS count, max(extract(epoch FROM now() - e."at"))::float8 AS oldest
        FROM "Transaction" t JOIN LATERAL (SELECT max("createdAt") AS "at" FROM "TransactionEvent" WHERE "transactionId" = t."id") e ON true
        WHERE t."status"::text = ANY(${[...OPEN]}) GROUP BY 1`,
      this.db.reconciliationException.count({ where: { status: 'OPEN' } }),
      this.db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM "FinancialAccount" a WHERE a."verification" = 'VERIFIED' AND a."createdAt" < now() - interval '1 hour'
        AND NOT EXISTS (SELECT 1 FROM "BalanceSnapshot" b WHERE b."accountId" = a."id" AND b."receivedAt" > now() - interval '1 hour')`,
      this.db.heartbeat.findUnique({ where: { name: 'worker' } }),
      this.db.auditLog.groupBy({ by: ['action'], where: { action: { in: [...WATCHED] }, createdAt: { gt: new Date(Date.now() - HOUR * 1000) } }, _count: true }),
    ]);
    const of = (s: string) => tx.find((r) => r.status === s);
    return {
      transactions: Object.fromEntries(OPEN.map((s) => [s, { count: of(s)?.count ?? 0, oldest: Math.max(0, of(s)?.oldest ?? 0) }])),
      openExceptions, staleAccounts: stale[0]!.n, workerSilence: beat && Math.max(0, (Date.now() - beat.at.getTime()) / 1000),
      security: Object.fromEntries(WATCHED.map((a) => [a, events.find((e) => e.action === a)?._count ?? 0])),
    };
  }
}

/** What needs a person. infra/prometheus/alerts.yml states the same limits for those who run Prometheus. */
export function problems(s: Snapshot): Map<string, string> {
  const t = (k: string) => s.transactions[k]!;
  const out = new Map<string, string>();
  const when = (bad: boolean, key: string, message: string) => bad && out.set(key, message);
  when(t('NEEDS_REVIEW').count > 0, 'NEEDS_REVIEW', `${t('NEEDS_REVIEW').count} transaction(s) need review. The outcome of a payment is unknown, or one came back. See Compliance, Needs review.`);
  when(t('AUTHORIZED').oldest > 10 * MIN, 'NOT_SUBMITTED', 'An approved transaction has not been sent for more than 10 minutes. The worker or a provider may be down, or compliance has an open alert about money that arrived in its account.');
  when(t('SUBMITTED').oldest > 48 * HOUR, 'SETTLEMENT_OVERDUE', 'A payment has had no settlement confirmation for more than 48 hours.');
  when(s.workerSilence === null || s.workerSilence > 5 * MIN, 'WORKER_SILENT', 'The background worker has not finished a round for more than 5 minutes. Payments are not being sent or followed.');
  when(s.staleAccounts > 0, 'BALANCES_STALE', `${s.staleAccounts} account(s) have had no balance from their provider for more than an hour.`);
  when(s.security['auth.refresh_reuse_detected']! > 0, 'SESSION_COPIED', 'A used session token was presented again in the last hour. The session was ended. It may have been copied.');
  when(s.security['auth.locked']! >= 5, 'MANY_LOCKOUTS', `${s.security['auth.locked']} accounts were locked after wrong passwords or codes in the last hour.`);
  return out;
}

const CHECK_MS = 60_000;
/**
 * Emails ALERT_EMAIL when a problem starts and when it ends. Every server runs this, so a stopped worker is noticed by the
 * others, and the database decides which one sends. If every server is down nobody can: watch /health/ready from outside.
 */
@Injectable()
export class AlertsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Alerts');
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private readonly started = Date.now();
  constructor(private readonly ops: OpsService, private readonly db: PrismaService, private readonly audit: AuditService, private readonly mailer: MailerService, @Inject(ENV) private readonly env: Env) {}

  onApplicationBootstrap() {
    if (this.env.ALERT_EMAIL) this.timer = setInterval(() => { this.running ??= this.check().catch((e: Error) => this.log.error(`Check failed: ${e.message}`)).finally(() => { this.running = undefined; }); }, CHECK_MS);
  }
  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.running;
  }

  async check(): Promise<void> {
    const found = problems(await this.ops.snapshot());
    if (Date.now() - this.started < 10 * 60_000 && (await this.db.heartbeat.count()) === 0) found.delete('WORKER_SILENT'); // First start: give it time.
    await this.daily();
    for (const [key, message] of found) {
      await this.db.opsAlert.createMany({ data: [{ key, message }], skipDuplicates: true });
      await this.once({ key }, `Problem: ${key.toLowerCase().replaceAll('_', ' ')}`, message);
    }
    for (const a of await this.db.opsAlert.findMany({ where: { key: { notIn: [...found.keys()], not: { startsWith: 'AUDIT' } } } })) {
      const { count } = await this.db.opsAlert.deleteMany({ where: { key: a.key, openedAt: a.openedAt } });
      if (count && a.notifiedAt) this.mailer.notify(this.env.ALERT_EMAIL!, `Resolved: ${a.key.toLowerCase().replaceAll('_', ' ')}`, `This has ended: ${a.message}`);
    }
  }

  /**
   * Checks the whole audit chain once a day and mails its last hash. The mailbox is a copy outside the database, so
   * somebody who rewrote the entire chain would still be found out.
   */
  private async daily() {
    const day = new Date().toISOString().slice(0, 10);
    const key = `AUDIT:${day}`;
    if (await this.db.opsAlert.findFirst({ where: { key, notifiedAt: { not: null } } })) return;
    const r = await this.audit.verify();
    const message = r.valid ? `The audit log is intact. ${r.entries} entries, last hash:\n${r.head}\n\nKeep this message. It proves later that these entries were not replaced.` : `The audit log is broken at entry ${r.brokenAt}. Stop changes, copy the database and start an incident.`;
    await this.db.opsAlert.createMany({ data: [{ key, message }], skipDuplicates: true });
    await this.once({ key }, r.valid ? `Audit log ${day}` : 'Problem: the audit log is broken', message);
    await this.db.opsAlert.deleteMany({ where: { key: { startsWith: 'AUDIT' }, openedAt: { lt: new Date(Date.now() - 7 * DAY_MS) } } });
  }

  /** Claims the message, sends it, and gives the claim back if the mail server refuses, so it is tried again. */
  private async once(where: { key: string }, subject: string, text: string) {
    const { count } = await this.db.opsAlert.updateMany({ where: { ...where, notifiedAt: null }, data: { notifiedAt: new Date() } });
    if (!count) return;
    this.log.warn(subject);
    await this.mailer.send(this.env.ALERT_EMAIL!, subject, `${text}\n\nEnvironment: ${this.env.APP_ENV}`).catch(() => this.db.opsAlert.updateMany({ where, data: { notifiedAt: null } }));
  }
}

@Injectable()
export class MetricsService {
  private readonly registry = new Registry();
  private readonly http = new Histogram({ name: 'treasury_http_request_duration_seconds', help: 'Time to answer, by route and status', labelNames: ['method', 'route', 'status'], buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15], registers: [this.registry] });
  private readonly gauge = (name: string, help: string, labelNames: string[] = []) => new Gauge({ name: `treasury_${name}`, help, labelNames, registers: [this.registry] });
  private readonly count = this.gauge('transactions', 'Transactions now in this status', ['status']);
  private readonly age = this.gauge('transaction_oldest_seconds', 'How long the oldest transaction has been in this status', ['status']);
  private readonly exceptions = this.gauge('reconciliation_exceptions_open', 'Open reconciliation exceptions');
  private readonly stale = this.gauge('accounts_without_recent_balance', 'Verified accounts with no balance from the provider for an hour');
  private readonly silence = this.gauge('worker_silence_seconds', 'Time since the worker finished a round. -1 if it never did');
  private readonly security = this.gauge('security_events_last_hour', 'Security events in the last hour', ['event']);

  constructor(private readonly ops: OpsService) { collectDefaultMetrics({ register: this.registry }); }

  /** The route pattern is recorded, never the address itself, which can hold IDs. */
  readonly middleware = (req: Request, res: Response, next: NextFunction) => {
    const end = this.http.startTimer();
    res.on('finish', () => end({ method: req.method, route: (req.route as { path?: string } | undefined)?.path ?? 'none', status: res.statusCode }));
    next();
  };

  async text() {
    const s = await this.ops.snapshot();
    for (const [status, v] of Object.entries(s.transactions)) { this.count.set({ status }, v.count); this.age.set({ status }, v.oldest); }
    for (const [event, n] of Object.entries(s.security)) this.security.set({ event }, n);
    this.exceptions.set(s.openExceptions);
    this.stale.set(s.staleAccounts);
    this.silence.set(s.workerSilence ?? -1);
    return this.registry.metrics();
  }
}

@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metrics: MetricsService, @Inject(ENV) private readonly env: Env) {}
  @Public() @SkipThrottle() @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8') @Get()
  read(@Headers('authorization') given = '') {
    if (!this.env.METRICS_TOKEN) throw notFound('Metrics');
    if (!timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(`Bearer ${this.env.METRICS_TOKEN}`)))) throw new AppError(401, 'UNAUTHENTICATED', 'A metrics token is needed');
    return this.metrics.text();
  }
}

@Module({ imports: [AuditModule], controllers: [MetricsController], providers: [OpsService, AlertsService, MetricsService], exports: [MetricsService] })
export class OpsModule {}
