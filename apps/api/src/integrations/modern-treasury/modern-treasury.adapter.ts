import { ProviderError } from '../../common/errors.js';
import { type JsonResponse, requestJson } from '../../common/http.js';
import type { Env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { BankingPort, ReportedBalance, SubmitRequest, TransferState } from '../ports.js';

const BASE = 'https://app.moderntreasury.com/api';
const MINOR = 100; // Correct for these currencies only. Modern Treasury also holds stablecoins, which have 6 decimals.
const CURRENCIES = ['USD', 'EUR'];
const NAME = 'Modern Treasury';
const MAX_PAGES = 50;

interface PaymentOrder { id: string; status: string; reconciliation_status?: string; external_id?: string; live_mode: boolean | string; current_return?: Return | null }
interface Return { id: string; status: string; reconciliation_status?: string; amount: number; currency: string; code?: string | null; reason?: string | null }
interface InternalAccount { id: string; currency: string; party_name: string; live_mode: boolean | string; metadata?: Record<string, string> }
interface BalanceReport {
  id: string; as_of_date: string; as_of_time?: string | null; live_mode: boolean | string;
  balances: { amount: number; balance_type: string; currency: string }[];
}

/**
 * Banking through Modern Treasury (docs.moderntreasury.com/platform/reference).
 * Tenancy: the operator must set metadata `organization_id` on each internal account.
 */
export class ModernTreasuryAdapter implements BankingPort {
  readonly info = { key: 'modern_treasury', name: NAME, capability: 'banking' as const };
  private readonly auth: string;
  private keyChecked = false;

  constructor(private readonly env: Env, private readonly base = BASE) {
    this.auth = `Basic ${Buffer.from(`${env.MODERN_TREASURY_ORG_ID}:${env.MODERN_TREASURY_API_KEY}`).toString('base64')}`;
  }

  async verifyAccount(externalId: string) {
    const a = await this.account(externalId);
    assertCurrency(a.currency);
    return { ownerTag: a.metadata?.organization_id ?? null, currency: a.currency, displayName: a.party_name };
  }

  async getBalances(externalId: string): Promise<ReportedBalance[]> {
    const { body: r } = await this.call<BalanceReport>('GET', `/internal_accounts/${encodeURIComponent(externalId)}/balance_reports/latest`);
    this.assertMode(r.live_mode);
    const pick = (...types: string[]) => types.map((t) => r.balances.find((b) => b.balance_type === t)).find(Boolean);
    const total = pick('current_ledger', 'closing_ledger');
    const available = pick('current_available', 'closing_available');
    // Without an available figure we cannot say what is spendable, so nothing is reported.
    if (!available) throw new ProviderError(NAME, 'REJECTED', 'balance report has no available balance');
    // Documented as HH:MM in the bank's local time. Without a time, the start of the day is the safe reading.
    assertCurrency(available.currency);
    const time = r.as_of_time ? /^(\d\d:\d\d)(:\d\d)?/.exec(r.as_of_time) : null;
    return [{
      asset: available.currency, ref: r.id, asOf: fromLocal(`${r.as_of_date}T${time?.[1] ?? '00:00'}${time?.[2] ?? ':00'}`, this.env.MODERN_TREASURY_TIMEZONE!),
      total: minor((total ?? available).amount), available: minor(available.amount),
    }];
  }

  /** Asks which mode the key is in, using a call that cannot move money. */
  async checkKey() {
    const { headers } = await this.call<unknown>('GET', '/ping');
    this.assertMode(headers.get('x-live-mode') ?? 'unknown');
    this.keyChecked = true;
  }

  async submit(req: SubmitRequest) {
    assertCurrency(req.asset);
    if (!this.keyChecked) await this.checkKey().catch((e: Error) => { throw new ProviderError(NAME, 'NOT_SENT', `key check failed: ${e.message}`); });
    const { body } = await this.call<PaymentOrder>('POST', '/payment_orders', {
      type: 'wire', // Banks route cross-border wires over SWIFT through their own membership.
      direction: 'credit',
      amount: req.amount.mul(MINOR).toNumber(),
      currency: req.asset,
      originating_account_id: req.sourceExternalId,
      receiving_account_id: req.destination,
      external_id: req.id,
      statement_descriptor: req.reference,
      metadata: { reference: req.reference, cross_border: String(req.crossBorder) },
    }, req.id);
    this.assertMode(body.live_mode);
    return { providerRef: body.id };
  }

  async lookup(id: string): Promise<TransferState | null> {
    const o = (await this.list<PaymentOrder>('/payment_orders', { external_id: id })).find((x) => x.external_id === id);
    if (!o) return null;
    const r = o.current_return;
    // A return can be "completed" before the account is credited. Reconciled is what the documentation calls certain.
    const back = o.status === 'returned' && r?.status === 'completed' && r.reconciliation_status === 'reconciled' && CURRENCIES.includes(r.currency);
    return { ...(back && { returned: { asset: r.currency, amount: minor(r.amount), ref: r.id } }), providerRef: o.id, providerStatus: o.status, state: STATES[o.status] ?? 'PENDING', reason: [r?.code, r?.reason].filter(Boolean).join(' ') || o.status, reconciled: o.reconciliation_status === 'reconciled' };
  }

  // ---------------------------------------------------------------- operator tool only (cli/bank.ts)

  async accounts() {
    const all = await this.list<InternalAccount>('/internal_accounts');
    all.forEach((a) => this.assertMode(a.live_mode));
    return all.map((a) => ({ id: a.id, name: a.party_name, currency: a.currency, ownerTag: a.metadata?.organization_id ?? null }));
  }

  /** Records which institution owns an account. An existing owner is never replaced. */
  async assign(accountId: string, organizationId: string) {
    const a = await this.account(accountId);
    const owner = a.metadata?.organization_id;
    if (owner && owner !== organizationId) throw new ProviderError(NAME, 'REJECTED', 'the account already belongs to another institution');
    await this.call('PATCH', `/internal_accounts/${encodeURIComponent(accountId)}`, { metadata: { ...a.metadata, organization_id: organizationId } });
    return this.verifyAccount(accountId);
  }

  // ---------------------------------------------------------------- helpers

  /** Reads every page. Pages can be blank with more to follow, so only a missing cursor means the end. */
  private async list<T>(path: string, query: Record<string, string> = {}): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ ...query, per_page: '100', ...(cursor && { after_cursor: cursor }) });
      const r: JsonResponse<T[]> = await this.call<T[]>('GET', `${path}?${q}`);
      out.push(...r.body);
      cursor = r.headers.get('x-after-cursor');
      if (!cursor) return out;
    }
    throw new ProviderError(NAME, 'UNKNOWN', 'the list did not end');
  }

  private async account(id: string) {
    const { body } = await this.call<InternalAccount>('GET', `/internal_accounts/${encodeURIComponent(id)}`);
    this.assertMode(body.live_mode);
    return body;
  }

  /** A live key in sandbox, or a test key in production, must fail loudly. */
  private assertMode(live: boolean | string) {
    if (String(live) !== String(this.env.APP_ENV === 'production'))
      throw new ProviderError(NAME, 'UNKNOWN', `key environment does not match APP_ENV=${this.env.APP_ENV}`);
  }

  private async call<T>(method: string, path: string, body?: unknown, idempotencyKey?: string) {
    return requestJson<T>(NAME, this.base + path, {
      method,
      headers: { Authorization: this.auth, 'Content-Type': 'application/json', ...(idempotencyKey && { 'Idempotency-Key': idempotencyKey }) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
}

/** Converts local wall-clock time to an instant. When the clocks go back the time occurs twice; the earlier one is returned. */
export function fromLocal(local: string, timeZone: string): Date {
  const wall = Date.parse(`${local}Z`);
  const offset = (t: number) => Date.parse(`${new Date(t).toLocaleString('sv-SE', { timeZone }).replace(' ', 'T')}Z`) - t;
  const tries = [wall - offset(wall - 86_400_000), wall - offset(wall + 86_400_000)];
  const exact = tries.filter((t) => t + offset(t) === wall);
  return new Date(Math.min(...(exact.length ? exact : tries)));
}
function assertCurrency(c: string) {
  if (!CURRENCIES.includes(c)) throw new ProviderError(NAME, 'REJECTED', `${c} is not supported as a bank currency`);
}
const minor = (n: number) => new Prisma.Decimal(n).div(MINOR);
const STATES: Record<string, TransferState['state']> = {
  needs_approval: 'PENDING', approved: 'PENDING', processing: 'PENDING', sent: 'PENDING', held: 'PENDING', stopped: 'PENDING',
  completed: 'SETTLED', denied: 'FAILED', cancelled: 'FAILED', failed: 'FAILED', returned: 'RETURNED', reversed: 'RETURNED',
};
