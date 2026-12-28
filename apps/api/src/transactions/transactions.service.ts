import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service.js';
import { type OrgPrincipal, AuthService } from '../auth/auth.service.js';
import { BalancesService } from '../accounts/balances.service.js';
import { base32, canonicalJson, sha256 } from '../common/crypto.js';
import { AppError, conflict, forbidden, invalid, notFound } from '../common/errors.js';
import { evaluate, policyOf } from '../compliance/engine.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import { type AccountKind, Prisma, type Transaction, type TransactionKind, type TransactionStatus } from '../generated/prisma/client.js';
import { FIAT, isFiat, network, parseAmount, token } from '../integrations/networks.js';
import { Integrations } from '../integrations/registry.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { canMove } from './lifecycle.js';
import type { InitiateDto, ListQuery } from './transactions.dto.js';

const SOURCE_KINDS: Record<TransactionKind, AccountKind[]> = {
  FIAT_PAYMENT: ['BANK'], CRYPTO_WITHDRAWAL: ['CUSTODY_WALLET'], CONVERSION: ['BANK', 'CUSTODY_WALLET'], INVESTMENT_REDEMPTION: ['INVESTMENT'],
};
export type Destination = { type: 'COUNTERPARTY' | 'OWN_ACCOUNT'; name: string; country?: string; network?: string; value: string };
export interface MoveOptions { actorId?: string; note?: string; reason?: string; data?: Prisma.TransactionUncheckedUpdateManyInput }

const include = {
  sourceAccount: { select: { id: true, label: true, kind: true, network: true } },
  counterparty: { select: { id: true, name: true, country: true } },
  initiatedBy: { select: { id: true, fullName: true } },
} satisfies Prisma.TransactionInclude;

@Injectable()
export class TransactionsService {
  constructor(
    private readonly db: PrismaService,
    private readonly integrations: Integrations,
    private readonly balances: BalancesService,
    private readonly audit: AuditService,
    private readonly auth: AuthService,
    private readonly realtime: RealtimeGateway,
    @Inject(ENV) private readonly env: Env,
  ) {}

  // ---------------------------------------------------------------- 1. initiation

  async initiate(p: OrgPrincipal, dto: InitiateDto, idempotencyKey: string) {
    const requestHash = sha256(canonicalJson({ ...dto, by: p.userId }));
    const replay = async () => {
      const existing = await this.db.transaction.findUnique({ where: { organizationId_idempotencyKey: { organizationId: p.organizationId, idempotencyKey } } });
      if (existing && existing.requestHash !== requestHash) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was used for a different request');
      return existing;
    };
    const existing = await replay();
    if (existing) return this.get(p, existing.id);

    const org = await this.db.organization.findUniqueOrThrow({ where: { id: p.organizationId } });
    if (org.status !== 'APPROVED') throw conflict('ORGANIZATION_NOT_APPROVED', 'Business verification must be approved before moving funds');
    const executor = this.integrations.executor(dto.kind);
    const source = await this.db.financialAccount.findFirst({ where: { id: dto.sourceAccountId, organizationId: p.organizationId } });
    if (!source) throw notFound('Source account');
    if (!SOURCE_KINDS[dto.kind].includes(source.kind)) throw invalid('That account cannot be used for this type of transaction');
    const amount = this.amountFor(source, dto.asset, dto.amount);
    const { destination, counterpartyId, destinationAccountId } = await this.resolveDestination(p, dto);

    let created: Transaction;
    try {
      created = await this.db.$transaction(async (tx) => {
        const t = await tx.transaction.create({
          data: {
            reference: `TRX-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${base32(randomBytes(5))}`,
            organizationId: p.organizationId, kind: dto.kind, sourceAccountId: source.id, destinationAccountId, counterpartyId,
            asset: dto.asset, amount, targetAsset: dto.targetAsset, destination: { ...destination }, purpose: dto.purpose, idempotencyKey, requestHash, initiatedById: p.userId, provider: executor.info.key,
          },
        });
        await tx.transactionEvent.create({ data: { transactionId: t.id, toStatus: 'INITIATED', actorId: p.userId } });
        await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'transaction.initiated', entityType: 'Transaction', entityId: t.id, data: { reference: t.reference, kind: t.kind, asset: t.asset, amount: t.amount, destination }, ip: p.ip });
        return t;
      });
    } catch (e) {
      // Two identical requests raced: the loser returns the winner's transaction.
      const winner = e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' ? await replay() : null;
      if (!winner) throw e;
      return this.get(p, winner.id);
    }
    await this.runChecks(created.id);
    return this.get(p, created.id);
  }

  private amountFor(source: { kind: AccountKind; currency: string | null; network: string | null }, asset: string, amount: string) {
    if (source.kind === 'BANK') {
      if (asset !== source.currency) throw invalid(`This account holds ${source.currency}`, 'CURRENCY_MISMATCH');
      return parseAmount(amount, isFiat(asset) ? 2 : 6);
    }
    if (source.kind === 'CUSTODY_WALLET') return parseAmount(amount, token(source.network!, this.env.APP_ENV, asset).decimals);
    return parseAmount(amount, 8);
  }

  private async resolveDestination(p: OrgPrincipal, dto: InitiateDto): Promise<{ destination: Destination; counterpartyId?: string; destinationAccountId?: string }> {
    if (dto.kind === 'CRYPTO_WITHDRAWAL' && dto.destinationAccountId) return this.ownWallet(p, dto);
    if (dto.kind === 'FIAT_PAYMENT' || dto.kind === 'CRYPTO_WITHDRAWAL') {
      const c = dto.counterpartyId && (await this.db.counterparty.findFirst({ where: { id: dto.counterpartyId, organizationId: p.organizationId } }));
      if (!c) throw notFound('Counterparty');
      if (c.status !== 'APPROVED') throw conflict('COUNTERPARTY_NOT_APPROVED', 'This counterparty has not been approved');
      const crypto = dto.kind === 'CRYPTO_WITHDRAWAL';
      if (c.kind !== (crypto ? 'CRYPTO' : 'BANK')) throw invalid('That counterparty cannot receive this type of transaction');
      if (!crypto && c.currency !== dto.asset) throw invalid(`This counterparty receives ${c.currency}`, 'CURRENCY_MISMATCH');
      if (crypto) {
        const source = await this.db.financialAccount.findUniqueOrThrow({ where: { id: dto.sourceAccountId } });
        if (source.network !== c.network) throw invalid(`The wallet is on ${network(source.network!).name} but the address is on ${network(c.network!).name}. Funds sent across networks are lost.`, 'NETWORK_MISMATCH');
      }
      return { counterpartyId: c.id, destination: { type: 'COUNTERPARTY', name: c.name, country: c.country, network: c.network ?? undefined, value: (crypto ? c.address : c.externalAccountId)! } };
    }
    const a = dto.destinationAccountId && (await this.db.financialAccount.findFirst({ where: { id: dto.destinationAccountId, organizationId: p.organizationId } }));
    if (!a) throw notFound('Destination account');
    if (a.verification !== 'VERIFIED') throw conflict('ACCOUNT_NOT_VERIFIED', 'The destination account is not verified');
    if (dto.kind === 'CONVERSION' && (!dto.targetAsset || isFiat(dto.asset) === isFiat(dto.targetAsset))) throw invalid('A conversion needs one fiat currency and one stablecoin');
    if (dto.kind === 'INVESTMENT_REDEMPTION' && !(FIAT as readonly string[]).includes(dto.targetAsset ?? '')) throw invalid('Choose the currency for the redemption proceeds');
    return { destinationAccountId: a.id, destination: { type: 'OWN_ACCOUNT', name: a.label, network: a.network ?? undefined, value: a.externalId } };
  }

  /** Between two wallets of the same institution. Every check and approval still applies. */
  private async ownWallet(p: OrgPrincipal, dto: InitiateDto): Promise<{ destination: Destination; destinationAccountId: string }> {
    // Remove only after the independent security review: approvers see no outside party that would raise a question.
    if (this.env.APP_ENV !== 'sandbox') throw forbidden('Transfers between your own wallets work on test networks only', 'TEST_NETWORKS_ONLY');
    if (dto.counterpartyId) throw invalid('Choose either a counterparty or one of your own wallets, not both');
    const [from, to] = await Promise.all([dto.sourceAccountId, dto.destinationAccountId!].map((id) => this.db.financialAccount.findFirst({ where: { id, organizationId: p.organizationId } })));
    if (!from) throw notFound('Source account');
    if (!to) throw notFound('Destination account');
    // Only wallets at the custodian. A watched address needs just a signature, so an outsider's could be passed off as own and skip payee approval and screening.
    if (to.kind !== 'CUSTODY_WALLET' || !to.address) throw invalid('Choose one of your custody wallets. Any other address must be an approved counterparty');
    if (to.verification !== 'VERIFIED') throw conflict('ACCOUNT_NOT_VERIFIED', 'The destination wallet is not verified with the custodian');
    if (from.network !== to.network) throw invalid(`The wallets are on ${network(from.network!).name} and ${network(to.network!).name}. Funds sent across networks are lost.`, 'NETWORK_MISMATCH');
    if (from.id === to.id || from.address?.toLowerCase() === to.address.toLowerCase()) throw invalid('Choose two different wallets');
    return { destinationAccountId: to.id, destination: { type: 'OWN_ACCOUNT', name: to.label, network: to.network!, value: to.address } };
  }

  // ---------------------------------------------------------------- 2-4. verification, funds, compliance

  /** Safe to repeat: it acts only while the transaction is INITIATED, so the worker can resume after a crash. */
  async runChecks(id: string): Promise<void> {
    const t = await this.db.transaction.findUniqueOrThrow({ where: { id }, include: { sourceAccount: true, counterparty: true } });
    if (t.status !== 'INITIATED') return;
    // Slow external calls happen before any lock is taken. A failure becomes "unknown", never a pass.
    const [balances, rate, screening] = await Promise.all([
      this.balances.refresh(t.sourceAccount).catch(() => null),
      this.integrations.adapters.rates?.usdPrice(t.asset) ?? null,
      t.counterparty
        ? this.integrations.adapters.screening?.screen({ partyType: t.counterparty.partyType, name: t.counterparty.name, country: t.counterparty.country, address: t.counterparty.address ?? undefined }).catch(() => null) ?? null
        : null,
    ]);
    const usdValue = rate ? t.amount.mul(rate).toDecimalPlaces(2) : null;

    const status = await this.db.$transaction(async (tx) => {
      // One at a time per account, or two transactions could each see the same money as available.
      await this.lockAccount(tx, t.sourceAccountId);
      const current = await tx.transaction.findUniqueOrThrow({ where: { id } });
      if (current.status !== 'INITIATED') return null;
      const now = new Date();
      const snapshot = balances?.find((b) => b.asset === t.asset);
      const spendable = snapshot ? snapshot.available.minus(await this.balances.committed(tx, t.sourceAccountId, t.asset, snapshot.asOf, id)) : null;
      const funds = await tx.sourceOfFunds.findFirst({ where: { accountId: t.sourceAccountId, status: 'APPROVED', validUntil: { gt: now } }, orderBy: { validUntil: 'desc' } });
      const recent = await tx.transaction.findMany({ where: { organizationId: t.organizationId, id: { not: id }, createdAt: { gt: new Date(now.getTime() - this.env.PATTERN_WINDOW_DAYS * 86_400_000) } }, select: { usdValue: true, createdAt: true } });
      const incomingUnderReview = await this.incomingUnderReview(tx, t.sourceAccountId);
      const result = evaluate(
        {
          now, accountVerified: t.sourceAccount.verification === 'VERIFIED', environmentMatches: t.sourceAccount.environment === this.env.APP_ENV,
          fundsApprovedUntil: funds?.validUntil ?? null, spendable: spendable?.toNumber() ?? null, sufficient: spendable?.gte(t.amount) ?? false,
          usdValue: usdValue?.toNumber() ?? null,
          counterparty: t.counterparty && { country: t.counterparty.country, approvedAt: t.counterparty.reviewedAt ?? now },
          matches: screening?.matches ?? null, incomingUnderReview,
          recent: recent.map((r) => ({ usdValue: r.usdValue?.toNumber() ?? null, createdAt: r.createdAt })),
        },
        policyOf(this.env),
      );
      await tx.complianceCheck.createMany({ data: result.checks.map((c) => ({ transactionId: id, check: c.check, outcome: c.outcome, detail: c.detail, evidence: { stage: c.stage, ...(c.evidence ? { matches: c.evidence as Prisma.InputJsonArray } : {}) } })) });
      await tx.complianceAlert.createMany({ data: result.alerts.map((a) => ({ ...a, transactionId: id, organizationId: t.organizationId })) });
      const data = { usdValue, riskScore: result.riskScore, requiredApprovals: !usdValue || usdValue.gte(this.env.DUAL_APPROVAL_USD) ? 2 : 1 };

      const path: TransactionStatus[] = ['ACCOUNT_VERIFIED', 'FUNDS_VALIDATED', 'PENDING_APPROVAL'];
      let from: TransactionStatus = 'INITIATED';
      const reached = result.outcome === 'PASS' ? path : path.slice(0, ['ACCOUNT', 'FUNDS', 'COMPLIANCE'].indexOf(result.stage));
      for (const to of reached) {
        await this.move(tx, id, from, to, { data });
        from = to;
      }
      if (result.outcome === 'PASS') return from;
      const to = result.outcome === 'FAIL' ? 'BLOCKED' : 'COMPLIANCE_HOLD';
      // Account and funding problems are the institution's to fix. Compliance findings must not be disclosed to it.
      const reason = result.stage === 'COMPLIANCE' ? (to === 'BLOCKED' ? 'Blocked by compliance' : 'Under compliance review') : result.checks.find((c) => c.stage === result.stage && c.outcome === result.outcome)!.detail;
      await this.move(tx, id, from, to, { reason, note: reason, data });
      return to;
    });
    if (status) this.realtime.transactionChanged(t.organizationId, id, status);
  }

  // ---------------------------------------------------------------- 5. authorization

  async approve(p: OrgPrincipal, id: string, otp: string, note?: string) {
    const t = await this.find(p, id);
    if (t.initiatedById === p.userId) throw forbidden('You started this transaction, so someone else must approve it', 'SEPARATION_OF_DUTIES');
    if (t.status !== 'PENDING_APPROVAL') throw conflict('NOT_AWAITING_APPROVAL', 'This transaction is not awaiting approval');
    await this.auth.stepUp(p, otp);
    const status = await this.db.$transaction(async (tx) => {
      const locked = await this.lockRow(tx, id);
      if (locked.status !== 'PENDING_APPROVAL') throw conflict('NOT_AWAITING_APPROVAL', 'This transaction is no longer awaiting approval');
      if (await tx.approval.findUnique({ where: { transactionId_userId: { transactionId: id, userId: p.userId } } })) throw conflict('ALREADY_APPROVED', 'You already approved this transaction');
      await tx.approval.create({ data: { transactionId: id, userId: p.userId, approved: true, note } });
      const count = await tx.approval.count({ where: { transactionId: id, approved: true } });
      await this.audit.record(tx, { organizationId: p.organizationId, actorId: p.userId, action: 'transaction.approved', entityType: 'Transaction', entityId: id, data: { approval: count, required: locked.requiredApprovals }, ip: p.ip });
      if (count < locked.requiredApprovals) return locked.status;
      await this.move(tx, id, 'PENDING_APPROVAL', 'AUTHORIZED', { actorId: p.userId, note: `${count} of ${locked.requiredApprovals} approvals` });
      return 'AUTHORIZED' as const;
    });
    this.realtime.transactionChanged(p.organizationId, id, status);
    return this.get(p, id);
  }

  async reject(p: OrgPrincipal, id: string, note: string) {
    const t = await this.find(p, id);
    if (t.initiatedById === p.userId) throw forbidden('Use cancel for your own transaction', 'SEPARATION_OF_DUTIES');
    await this.db.$transaction(async (tx) => {
      await this.lockRow(tx, id);
      if (!(await tx.approval.findUnique({ where: { transactionId_userId: { transactionId: id, userId: p.userId } } }))) await tx.approval.create({ data: { transactionId: id, userId: p.userId, approved: false, note } });
      await this.move(tx, id, 'PENDING_APPROVAL', 'REJECTED', { actorId: p.userId, note, reason: 'Rejected by an approver' });
    });
    this.realtime.transactionChanged(p.organizationId, id, 'REJECTED');
    return this.get(p, id);
  }

  async cancel(p: OrgPrincipal, id: string) {
    const t = await this.find(p, id);
    if (t.initiatedById !== p.userId) throw forbidden('Only the person who started it can cancel');
    await this.db.$transaction((tx) => this.move(tx, id, 'PENDING_APPROVAL', 'CANCELLED', { actorId: p.userId, reason: 'Cancelled by the initiator' }));
    this.realtime.transactionChanged(p.organizationId, id, 'CANCELLED');
    return this.get(p, id);
  }

  // ---------------------------------------------------------------- shared

  /** Single path for every status change: checked, conditional on the current status, recorded and audited. */
  async move(tx: Tx, id: string, from: TransactionStatus, to: TransactionStatus, o: MoveOptions = {}) {
    if (!canMove(from, to)) throw new Error(`Illegal transition ${from} -> ${to}`);
    const { count } = await tx.transaction.updateMany({ where: { id, status: from }, data: { ...o.data, status: to, statusReason: o.reason ?? null } });
    if (!count) throw conflict('STATE_CHANGED', 'The transaction changed in the meantime. Reload and try again.');
    await tx.transactionEvent.create({ data: { transactionId: id, fromStatus: from, toStatus: to, actorId: o.actorId, note: o.note } });
    const { organizationId } = await tx.transaction.findUniqueOrThrow({ where: { id }, select: { organizationId: true } });
    await this.audit.record(tx, { organizationId, actorId: o.actorId, action: `transaction.${to.toLowerCase()}`, entityType: 'Transaction', entityId: id, data: { from, to, note: o.note } });
  }

  /** A serious alert about money that arrived in this account has not been cleared. */
  async incomingUnderReview(db: Tx, accountId: string): Promise<boolean> {
    return !!(await db.complianceAlert.findFirst({ where: { status: { in: ['OPEN', 'ESCALATED'] }, severity: { in: ['HIGH', 'CRITICAL'] }, deposit: { accountId } }, select: { id: true } }));
  }

  lockAccount(tx: Tx, accountId: string) {
    return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${accountId}, 0))`;
  }
  async lockRow(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "Transaction" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.transaction.findUniqueOrThrow({ where: { id } });
  }

  async list(p: OrgPrincipal, q: ListQuery) {
    const rows = await this.db.transaction.findMany({
      where: { organizationId: p.organizationId, status: q.status, kind: q.kind }, include, orderBy: { id: 'desc' }, take: q.limit + 1, ...(q.cursor && { cursor: { id: q.cursor }, skip: 1 }),
    });
    const items = rows.slice(0, q.limit);
    return { items: items.map(orgView), nextCursor: rows.length > q.limit ? items.at(-1)!.id : null };
  }

  async get(p: OrgPrincipal, id: string) {
    const t = await this.db.transaction.findFirst({
      where: { id, organizationId: p.organizationId },
      include: {
        ...include, events: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }, approvals: { include: { user: { select: { fullName: true } } }, orderBy: { createdAt: 'asc' } },
        checks: { orderBy: { id: 'asc' } }, journals: { include: { lines: true }, orderBy: { createdAt: 'asc' } }, exceptions: { select: { id: true, type: true, detail: true, status: true, createdAt: true } },
      },
    });
    if (!t) throw notFound('Transaction');
    return { ...orgView(t), checks: t.checks.filter((c) => (c.evidence as { stage?: string } | null)?.stage !== 'COMPLIANCE').map(({ evidence: _, ...c }) => c) };
  }

  private async find(p: OrgPrincipal, id: string) {
    const t = await this.db.transaction.findFirst({ where: { id, organizationId: p.organizationId } });
    if (!t) throw notFound('Transaction');
    return t;
  }

  assertKey(key: string | undefined): string {
    if (!key || !/^[\w-]{16,100}$/.test(key)) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 16 to 100 letters, digits, hyphens or underscores');
    return key;
  }
}

/** Removes what an institution must not see or does not need. */
function orgView<T extends Transaction>(t: T) {
  const { riskScore: _r, requestHash: _h, idempotencyKey: _k, ...rest } = t;
  return rest;
}
