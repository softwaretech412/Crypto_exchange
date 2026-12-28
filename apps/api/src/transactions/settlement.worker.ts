import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { BalancesService } from '../accounts/balances.service.js';
import { DepositsService } from '../accounts/deposits.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { Principal } from '../auth/auth.service.js';
import { conflict, notFound, ProviderError } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';
import type { Prisma, Transaction, TransactionStatus } from '../generated/prisma/client.js';
import type { ChainTransfer, TransferState } from '../integrations/ports.js';
import { Integrations } from '../integrations/registry.js';
import { LedgerService } from '../ledger/ledger.service.js';
import { RealtimeGateway } from '../realtime/realtime.gateway.js';
import { type Destination, type MoveOptions, TransactionsService } from './transactions.service.js';

const TICK_MS = 5_000;
const BALANCE_EVERY_MS = 5 * 60_000;
const STALE_MS = 2 * 60_000;
const OVERDUE_MS = 48 * 3_600_000;
/** Banks return payments days after completing and reconciling them, so finished bank payments stay under watch. */
const RETURN_WINDOW_MS = 30 * 86_400_000;
const RETURN_CHECK_MS = 15 * 60_000;

/**
 * Submits authorized transactions and follows them to settlement and reconciliation.
 * Several workers may run at once: every step is a conditional status update, so only one of them wins.
 */
@Injectable()
export class SettlementWorker implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger(SettlementWorker.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private balancesAt = 0;

  constructor(
    private readonly db: PrismaService, private readonly integrations: Integrations, private readonly balances: BalancesService, private readonly deposits: DepositsService, private readonly transactions: TransactionsService,
    private readonly ledger: LedgerService, private readonly audit: AuditService, private readonly realtime: RealtimeGateway, @Inject(ENV) private readonly env: Env,
  ) {}

  onApplicationBootstrap() {
    if (this.env.WORKER_ENABLED) this.timer = setInterval(() => { this.running ??= this.tick().finally(() => { this.running = undefined; }); }, TICK_MS);
  }
  async onApplicationShutdown() {
    clearInterval(this.timer);
    await this.running;
  }

  async tick(): Promise<void> {
    const stale = new Date(Date.now() - STALE_MS);
    await this.each('INITIATED', (t) => this.transactions.runChecks(t.id), stale);
    await this.each('AUTHORIZED', (t) => this.submit(t));
    await this.each('SUBMITTING', (t) => this.toReview(t, 'SUBMISSION_INTERRUPTED', 'The process stopped during submission, so the outcome is unknown'), stale);
    await this.each('NEEDS_REVIEW', (t) => this.recover(t));
    await this.each('SUBMITTED', (t) => this.follow(t));
    await this.each('SETTLED', (t) => this.reconcile(t));
    await this.each('RECONCILED', (t) => this.watchReturn(t), new Date(Date.now() - RETURN_CHECK_MS), { kind: 'FIAT_PAYMENT', settledAt: { gt: new Date(Date.now() - RETURN_WINDOW_MS) } });
    if (Date.now() - this.balancesAt > BALANCE_EVERY_MS) {
      this.balancesAt = Date.now();
      for (const a of await this.db.financialAccount.findMany()) {
        await this.balances.refresh(a).catch((e: Error) => this.log.warn(`Balance of ${a.id}: ${e.message}`));
        await this.deposits.sync(a).catch((e: Error) => this.log.warn(`Deposits of ${a.id}: ${e.message}`));
      }
    }
    await this.db.heartbeat.upsert({ where: { name: 'worker' }, create: { name: 'worker', at: new Date() }, update: { at: new Date() } });
  }

  // ---------------------------------------------------------------- 6. execution

  private async submit(t: Transaction) {
    const ready = await this.recheck(t);
    if (ready === 'LATER') return;
    if (ready !== 'OK') return void (await this.move(t, 'AUTHORIZED', 'FAILED', { reason: ready, note: 'Stopped before submission. Nothing was sent.' }));
    const source = await this.db.financialAccount.findUniqueOrThrow({ where: { id: t.sourceAccountId } });
    const org = await this.db.organization.findUniqueOrThrow({ where: { id: t.organizationId } });
    const executor = this.integrations.executor(t.kind);
    const destination = t.destination as unknown as Destination;

    // Committed before the call. From here on, silence means "unknown", not "failed".
    if (!(await this.move(t, 'AUTHORIZED', 'SUBMITTING'))) return;
    try {
      const { providerRef } = await executor.submit({
        id: t.id, reference: t.reference, asset: t.asset, amount: t.amount, targetAsset: t.targetAsset ?? undefined, sourceExternalId: source.externalId, network: source.network ?? undefined,
        destination: destination.value, crossBorder: !!destination.country && destination.country !== org.country,
      });
      await this.move(t, 'SUBMITTING', 'SUBMITTED', { data: { providerRef }, note: `Accepted by ${executor.info.name}` });
    } catch (e) {
      const outcome = e instanceof ProviderError ? e.outcome : 'UNKNOWN';
      const message = (e as Error).message;
      this.log.warn(`${t.reference} submission: ${outcome} ${message}`);
      if (outcome === 'NOT_SENT') await this.move(t, 'SUBMITTING', 'AUTHORIZED', { note: 'Provider unreachable; it will be tried again' });
      else if (outcome === 'REJECTED') await this.move(t, 'SUBMITTING', 'FAILED', { reason: message, note: 'Refused by the provider' });
      else await this.toReview(t, 'SUBMISSION_UNKNOWN', `No clear answer from the provider: ${message}`);
    }
  }

  /** Hours may pass between checks and approval, so whatever could have changed is tested again. */
  private async recheck(t: Transaction): Promise<string> {
    const [org, account, counterparty, own] = await Promise.all([
      this.db.organization.findUniqueOrThrow({ where: { id: t.organizationId } }),
      this.db.financialAccount.findUniqueOrThrow({ where: { id: t.sourceAccountId } }),
      t.counterpartyId ? this.db.counterparty.findUniqueOrThrow({ where: { id: t.counterpartyId } }) : null,
      t.kind === 'CRYPTO_WITHDRAWAL' && t.destinationAccountId ? this.db.financialAccount.findUniqueOrThrow({ where: { id: t.destinationAccountId } }) : null,
    ]);
    if (org.status !== 'APPROVED') return 'The institution is no longer approved';
    if (account.verification !== 'VERIFIED') return 'The source account is no longer verified';
    if (counterparty) {
      const d = t.destination as unknown as Destination;
      if (counterparty.status !== 'APPROVED') return 'The counterparty is no longer approved';
      if ((counterparty.address ?? counterparty.externalAccountId) !== d.value) return 'The counterparty details changed after approval';
    }
    if (own && (own.verification !== 'VERIFIED' || own.address !== (t.destination as unknown as Destination).value)) return 'The destination wallet changed after approval';
    // Waits, already approved, until compliance clears the alert. Suspending the institution stops it for good.
    if (await this.transactions.incomingUnderReview(this.db, account.id)) return 'LATER';
    const balances = await this.balances.refresh(account).catch(() => null);
    const b = balances?.find((x) => x.asset === t.asset);
    if (!b) return 'LATER';
    const others = await this.balances.committed(this.db, account.id, t.asset, b.asOf, t.id);
    return b.available.minus(others).gte(t.amount) ? 'OK' : 'The balance no longer covers this and the other committed transactions';
  }

  // ---------------------------------------------------------------- 7. settlement

  private async follow(t: Transaction) {
    const s = await this.lookup(t);
    if (!s) return;
    if (s.state === 'FAILED' || s.state === 'RETURNED') return void (await this.move(t, 'SUBMITTED', 'FAILED', { reason: `Provider reported ${s.providerStatus}${s.reason && s.reason !== s.providerStatus ? `: ${s.reason}` : ''}` }));
    if (s.state === 'PENDING') return this.watchOverdue(t);

    let chain: ChainTransfer | undefined;
    if (t.kind === 'CRYPTO_WITHDRAWAL') {
      // The custodian's word is not enough: our own node must show the same transfer as final.
      const d = t.destination as unknown as Destination;
      if (!s.chainTxHash) return this.watchOverdue(t);
      chain = await this.integrations.chain(d.network!).inspectTransfer(s.chainTxHash, { asset: t.asset, amount: t.amount, to: d.value });
      if (!chain.found || !chain.final) return this.watchOverdue(t);
      if (!chain.success || !chain.matches) return this.toReview(t, 'CHAIN_MISMATCH', `The chain does not show this transfer as the custodian described it (${s.chainTxHash})`);
    }
    if (!t.counterpartyId && t.kind !== 'CRYPTO_WITHDRAWAL' && !s.received) return this.toReview(t, 'PROCEEDS_MISSING', 'The provider reported settlement without the amount received');

    const evidence: Prisma.InputJsonObject = {
      provider: t.provider, providerRef: s.providerRef, providerStatus: s.providerStatus, observedAt: new Date().toISOString(),
      ...(chain && { chain: { hash: s.chainTxHash!, block: chain.block ?? null, confirmations: chain.confirmations } }),
      ...(s.received && { received: { asset: s.received.asset, amount: s.received.amount.toFixed() } }),
    };
    const done = await this.move(t, 'SUBMITTED', 'SETTLED', { data: { settledAt: new Date(), settlementEvidence: evidence, chainTxHash: s.chainTxHash, providerRef: s.providerRef }, note: 'Settlement confirmed' }, (tx) => this.ledger.postSettlement(tx, t, s));
    if (done) {
      const accounts = await this.db.financialAccount.findMany({ where: { id: { in: [t.sourceAccountId, ...(t.kind === 'CRYPTO_WITHDRAWAL' && t.destinationAccountId ? [t.destinationAccountId] : [])] } } });
      for (const a of accounts) await this.balances.refresh(a).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- 8. reconciliation

  private async reconcile(t: Transaction) {
    if (t.kind === 'CRYPTO_WITHDRAWAL') return void (await this.move(t, 'SETTLED', 'RECONCILED', { data: { reconciledAt: new Date() }, note: 'Asset, amount and recipient match the blockchain' }));
    const s = await this.lookup(t);
    if (s?.state === 'RETURNED') return this.returned(t, s);
    if (s?.reconciled) return void (await this.move(t, 'SETTLED', 'RECONCILED', { data: { reconciledAt: new Date() }, note: 'Matched to the bank statement by the provider' }));
    if (Date.now() - t.settledAt!.getTime() > OVERDUE_MS) await this.openException(t, 'UNRECONCILED', 'Settled more than 48 hours ago without a matching statement record');
  }

  private async watchReturn(t: Transaction) {
    const s = await this.lookup(t);
    if (s?.state === 'RETURNED') await this.returned(t, s);
  }
  private returned(t: Transaction, s: TransferState) {
    return this.toReview(t, 'RETURNED_AFTER_SETTLEMENT', `Provider reported ${s.providerStatus} after settlement${s.reason && s.reason !== s.providerStatus ? `: ${s.reason}` : ''}`);
  }

  private async recover(t: Transaction) {
    if (t.settledAt) return; // Money moved and something is wrong afterwards: a person decides.
    const open = await this.db.reconciliationException.findFirst({ where: { transactionId: t.id, status: 'OPEN', type: { in: ['SUBMISSION_UNKNOWN', 'SUBMISSION_INTERRUPTED'] } } });
    if (!open) return;
    const s = await this.lookup(t);
    if (!s) return; // "Not found" can also mean "not visible yet", so it is never treated as failure automatically.
    await this.move(t, 'NEEDS_REVIEW', 'SUBMITTED', { data: { providerRef: s.providerRef }, note: 'Found at the provider' }, (tx) =>
      tx.reconciliationException.update({ where: { id: open.id }, data: { status: 'RESOLVED', resolution: 'Found at the provider automatically', resolvedAt: new Date() } }));
  }

  /** Staff confirm that a submission never happened. The provider is asked once more first. */
  async markNotSent(p: Principal, id: string, note: string) {
    const t = await this.db.transaction.findUnique({ where: { id } });
    if (!t) throw notFound('Transaction');
    if (t.status !== 'NEEDS_REVIEW' || t.settledAt || t.providerRef) throw conflict('NOT_APPLICABLE', 'Only a submission with an unknown outcome can be closed this way');
    if (await this.integrations.executor(t.kind).lookup(t.id)) throw conflict('FOUND_AT_PROVIDER', 'The provider does have this transaction. It will be followed automatically.');
    await this.move(t, 'NEEDS_REVIEW', 'FAILED', { actorId: p.userId, reason: 'Confirmed as never executed', note: 'The provider confirmed it never received this payment' }, async (tx) => {
      await tx.reconciliationException.updateMany({ where: { transactionId: id, status: 'OPEN' }, data: { status: 'RESOLVED', resolution: note, resolvedById: p.userId, resolvedAt: new Date() } });
      await this.audit.staffNote(tx, p, 'Transaction', id, 'NOT_SENT', note);
    });
  }

  /** Staff close a payment that came back after settlement. The bank's confirmation decides, not the person. */
  async closeReturned(p: Principal, id: string, note: string) {
    const t = await this.db.transaction.findUnique({ where: { id }, include: { exceptions: { where: { status: 'OPEN', type: 'RETURNED_AFTER_SETTLEMENT' } } } });
    if (!t) throw notFound('Transaction');
    if (t.status !== 'NEEDS_REVIEW' || !t.settledAt || !t.counterpartyId || !t.exceptions.length) throw conflict('NOT_APPLICABLE', 'Only a payment returned after settlement can be closed this way');
    const s = await this.lookup(t);
    if (s?.state !== 'RETURNED' || !s.returned) throw conflict('RETURN_NOT_CONFIRMED', 'The provider has not confirmed that the money is back in the account yet. Try again later.');
    const { asset, amount, ref } = s.returned;
    if (asset !== t.asset || !amount.gt(0) || amount.gt(t.amount)) throw conflict('RETURN_MISMATCH', `The provider reports ${amount.toFixed()} ${asset} returned, which does not fit this payment`);
    const kept = t.amount.minus(amount);
    const evidence = { provider: t.provider, returnRef: ref, providerStatus: s.providerStatus, reason: s.reason ?? null, returned: { asset, amount: amount.toFixed() }, kept: kept.toFixed(), observedAt: new Date().toISOString() };
    const reason = `Returned by the bank${s.reason && s.reason !== s.providerStatus ? `: ${s.reason}` : ''}`;
    const done = await this.move(t, 'NEEDS_REVIEW', 'RETURNED', { actorId: p.userId, reason, note: `${amount.toFixed(2)} ${asset} is back in the account${kept.gt(0) ? `; ${kept.toFixed(2)} was kept by the banks` : ''}`, data: { returnedAt: new Date(), returnEvidence: evidence } }, async (tx) => {
      await this.ledger.postReturn(tx, t, amount);
      await tx.reconciliationException.updateMany({ where: { transactionId: id, status: 'OPEN' }, data: { status: 'RESOLVED', resolution: note, resolvedById: p.userId, resolvedAt: new Date() } });
      await this.audit.staffNote(tx, p, 'Transaction', id, 'RETURNED', note);
    });
    if (!done) throw conflict('STATE_CHANGED', 'The transaction changed in the meantime. Reload and try again.');
  }

  // ---------------------------------------------------------------- helpers

  private async each(status: TransactionStatus, fn: (t: Transaction) => Promise<unknown>, olderThan?: Date, where: Prisma.TransactionWhereInput = {}) {
    const rows = await this.db.transaction.findMany({ where: { ...where, status, updatedAt: { lt: olderThan } }, orderBy: { updatedAt: 'asc' }, take: 50 });
    for (const t of rows) {
      try {
        await fn(t);
      } catch (e) {
        this.log.error(`${t.reference} in ${status}: ${(e as Error).message}`);
      }
      // Moves it to the back of the queue, so one stuck item cannot starve the others.
      await this.db.transaction.updateMany({ where: { id: t.id, status }, data: { updatedAt: new Date() } });
    }
  }

  private lookup(t: Transaction): Promise<TransferState | null> {
    return this.integrations.executor(t.kind).lookup(t.id);
  }

  /** Returns false if another worker got there first. */
  private async move(t: Transaction, from: TransactionStatus, to: TransactionStatus, o: MoveOptions = {}, also?: (tx: Prisma.TransactionClient) => Promise<unknown>): Promise<boolean> {
    const moved = await this.db.$transaction(async (tx) => {
      const row = await this.transactions.lockRow(tx, t.id);
      if (row.status !== from) return false;
      await also?.(tx);
      await this.transactions.move(tx, t.id, from, to, o);
      return true;
    });
    if (moved) this.realtime.transactionChanged(t.organizationId, t.id, to);
    return moved;
  }

  private async toReview(t: Transaction, type: string, detail: string, from: TransactionStatus = t.status === 'AUTHORIZED' ? 'SUBMITTING' : t.status) {
    await this.move(t, from, 'NEEDS_REVIEW', { reason: detail, note: detail }, (tx) => tx.reconciliationException.create({ data: { organizationId: t.organizationId, transactionId: t.id, type, detail } }));
  }

  private async watchOverdue(t: Transaction) {
    const sent = await this.db.transactionEvent.findFirst({ where: { transactionId: t.id, toStatus: 'SUBMITTED' }, orderBy: { createdAt: 'desc' } });
    if (sent && Date.now() - sent.createdAt.getTime() > OVERDUE_MS) await this.openException(t, 'SETTLEMENT_OVERDUE', 'No settlement confirmation after 48 hours');
  }
  private async openException(t: Transaction, type: string, detail: string) {
    if (!(await this.db.reconciliationException.findFirst({ where: { transactionId: t.id, type } }))) await this.db.reconciliationException.create({ data: { organizationId: t.organizationId, transactionId: t.id, type, detail } });
  }
}
