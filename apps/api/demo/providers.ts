// Simulated providers for the sales demo. They live outside src, so no build of the product contains them.
// Every name and reference says "demo" or "simulated", because these figures must never be taken for real ones.
import { ProviderError } from '../src/common/errors.js';
import { Prisma } from '../src/generated/prisma/client.js';
import type { BankingPort, ChainPort, CustodyPort, IncomingTransfer, ProviderInfo, RatesPort, ReportedBalance, ScreeningPort, SubmitRequest, TransferState } from '../src/integrations/ports.js';
import type { Adapters } from '../src/integrations/registry.js';

const dec = (v: string | number) => new Prisma.Decimal(v);
const DAY = 86_400_000;
/** A bank payment to this payee is always sent back after settlement. */
export const RETURNING_PAYEE = 'DEMO-PAYEE-RETURNS';

interface Sent { req: SubmitRequest; at: number; settled: boolean; returned: boolean }
interface Holding { owner: string; name: string; assets: Record<string, string>; address?: string; incoming?: IncomingTransfer[] }

/** Time that passes at the simulated providers. The seed sets `instant` so its history is ready at once. */
export class DemoClock { instant = false; age(s: Sent) { return this.instant ? Infinity : (Date.now() - s.at) / 1000; } }

abstract class Simulated {
  abstract readonly info: ProviderInfo;
  protected readonly sent = new Map<string, Sent>();
  constructor(protected readonly clock: DemoClock, readonly holdings: Map<string, Holding>) {}

  submit(req: SubmitRequest) {
    if (!this.sent.has(req.id)) this.sent.set(req.id, { req, at: Date.now(), settled: false, returned: false });
    return Promise.resolve({ providerRef: this.ref(req.id) });
  }
  protected ref(id: string) { return `DEMO-${id.slice(-12).toUpperCase()}`; }
  protected holding(id: string): Holding {
    const h = this.holdings.get(id);
    if (!h) throw new ProviderError(this.info.name, 'REJECTED', 'no such demo account');
    return h;
  }
  async getBalances(externalId: string): Promise<ReportedBalance[]> {
    const mine = [...this.sent.values()].filter((s) => s.req.sourceExternalId === externalId && !s.returned);
    return Object.entries(this.holding(externalId).assets).map(([asset, start]) => {
      const out = (rows: Sent[]) => rows.filter((s) => s.req.asset === asset).reduce((n, s) => n.add(s.req.amount), dec(0));
      return { asset, total: dec(start).minus(out(mine.filter((s) => s.settled))), available: dec(start).minus(out(mine)), asOf: new Date(), ref: 'DEMO' };
    });
  }
}

export class DemoBank extends Simulated implements BankingPort {
  readonly info = { key: 'demo_bank', name: 'Simulated bank (demo)', capability: 'banking' as const };
  async verifyAccount(id: string) { const h = this.holding(id); return { ownerTag: h.owner, currency: Object.keys(h.assets)[0], displayName: h.name }; }
  async listIncoming(id: string) { return { items: this.holding(id).incoming ?? [], cursor: 'demo' }; }
  /** Settles after 15 seconds, appears on the statement after 30. */
  async lookup(id: string): Promise<TransferState | null> {
    const s = this.sent.get(id);
    if (!s) return null;
    const base = { providerRef: this.ref(id), reconciled: false };
    const age = this.clock.age(s);
    if (age < 15) return { ...base, state: 'PENDING', providerStatus: 'processing' };
    if (s.req.destination === RETURNING_PAYEE) {
      if (s.settled) {
        s.returned = true;
        return { ...base, state: 'RETURNED', providerStatus: 'returned', reason: 'Beneficiary account closed (simulated)', returned: { asset: s.req.asset, amount: s.req.amount, ref: `${base.providerRef}-RETURN` } };
      }
      s.settled = true;
      return { ...base, state: 'SETTLED', providerStatus: 'completed' };
    }
    s.settled = true;
    return { ...base, state: 'SETTLED', providerStatus: 'completed', reconciled: age >= 30 };
  }
}

export class DemoCustody extends Simulated implements CustodyPort {
  readonly info = { key: 'demo_custody', name: 'Simulated custodian (demo)', capability: 'custody' as const };
  private created = 0;
  async createWallet(name: string, owner: string) {
    const externalId = `DEMO-VAULT-NEW-${++this.created}`;
    this.holdings.set(externalId, { owner, name, assets: { USDC: '0' }, address: `0x${'0'.repeat(36)}${String(9000 + this.created)}` });
    return { externalId };
  }
  async verifyAccount(id: string) { const h = this.holding(id); return { ownerTag: h.owner, address: h.address, displayName: h.name }; }
  /** Broadcast after 10 seconds. */
  async lookup(id: string): Promise<TransferState | null> {
    const s = this.sent.get(id);
    if (!s) return null;
    const base = { providerRef: this.ref(id), reconciled: false };
    if (this.clock.age(s) < 10) return { ...base, state: 'PENDING', providerStatus: 'signing' };
    s.settled = true;
    return { ...base, state: 'SETTLED', providerStatus: 'completed', chainTxHash: `DEMO-NOT-ON-A-CHAIN-${id}` };
  }
  /** What another demo wallet sent here has arrived once it settled. */
  override async getBalances(id: string): Promise<ReportedBalance[]> {
    const address = this.holding(id).address?.toLowerCase();
    const got = [...this.sent.values()].filter((s) => s.settled && s.req.destination.toLowerCase() === address);
    return (await super.getBalances(id)).map((b) => { const n = got.filter((s) => s.req.asset === b.asset).reduce((x, s) => x.add(s.req.amount), dec(0)); return { ...b, total: b.total.add(n), available: b.available.add(n) }; });
  }
  find(hash: string) { return [...this.sent.values()].find((s) => hash === `DEMO-NOT-ON-A-CHAIN-${s.req.id}`); }
  age(s: Sent) { return this.clock.age(s); }
}

/** Final 25 seconds after sending. Compares asset, amount and recipient as the real node adapter does. */
export class DemoChain implements ChainPort {
  constructor(readonly network: string, private readonly custody: DemoCustody) {}
  status() { return Promise.resolve({ height: '1', feeEstimate: { asset: 'ETH', amount: dec('0.0005'), basis: 'simulated (demo)' } }); }
  async getBalances(address: string): Promise<ReportedBalance[]> {
    const id = [...this.custody.holdings].find(([, h]) => h.address?.toLowerCase() === address.toLowerCase())?.[0];
    return id ? this.custody.getBalances(id) : [];
  }
  async listIncoming(address: string) { return { items: [...this.custody.holdings.values()].find((h) => h.address?.toLowerCase() === address.toLowerCase())?.incoming ?? [], cursor: '1' }; }
  async inspectTransfer(hash: string, e: { asset: string; amount: Prisma.Decimal; to: string }) {
    const s = this.custody.find(hash);
    if (!s) return { found: false, final: false, success: false, confirmations: 0, matches: false };
    const final = this.custody.age(s) >= 25;
    return { found: true, final, success: true, confirmations: final ? 64 : 12, block: 'demo', matches: s.req.asset === e.asset && s.req.amount.eq(e.amount) && s.req.destination.toLowerCase() === e.to.toLowerCase() };
  }
}

/** Matches on words in the invented names, so a presenter can trigger each outcome. */
export class DemoScreening implements ScreeningPort {
  readonly info = { key: 'demo_screening', name: 'Simulated screening (demo)', capability: 'screening' as const };
  screen({ name }: { name: string }) {
    const hit = /sanctioned example/i.test(name) ? { score: 0.99, topics: ['sanction'] } : /similar name/i.test(name) ? { score: 0.78, topics: ['role.pep'] } : null;
    return Promise.resolve({ matches: hit ? [{ id: 'DEMO-LIST-1', name: `${name} (invented list entry)`, ...hit }] : [], checkedAt: new Date() });
  }
}
export class DemoRates implements RatesPort {
  readonly info = { key: 'demo_rates', name: 'Fixed demo rates', capability: 'rates' as const };
  private readonly usd: Record<string, string> = { USD: '1', EUR: '1.10', USDC: '1', ETH: '3000', POL: '0.50' };
  usdPrice(asset: string) { return Promise.resolve(this.usd[asset] ? dec(this.usd[asset]) : null); }
}

const ago = (days: number) => new Date(Date.now() - days * DAY);
const arrival = (n: number, asset: string, amount: string, days: number, sender: string, description: string): IncomingTransfer => ({ externalId: `DEMO-IN-${n}`, asset, amount: dec(amount), occurredAt: ago(days), sender, description });

export function demoProviders() {
  const clock = new DemoClock();
  const bank = new DemoBank(clock, new Map<string, Holding>([
    ['DEMO-BANK-USD', { owner: '', name: 'Operating account', assets: { USD: '4850000' }, incoming: [arrival(1, 'USD', '312400.00', 9, 'Example Retail Group', 'Invoice 2041'), arrival(2, 'USD', '128750.50', 4, 'Sample Foods Inc', 'Invoice 2047'), arrival(3, 'USD', '64200.00', 1, 'Example Retail Group', 'Invoice 2052')] }],
    ['DEMO-BANK-EUR', { owner: '', name: 'Euro suppliers account', assets: { EUR: '920000' }, incoming: [arrival(4, 'EUR', '87300.00', 3, 'Muster Handel GmbH', 'Rechnung 118')] }],
  ]));
  const custody = new DemoCustody(clock, new Map<string, Holding>([
    ['DEMO-VAULT-1', { owner: '', name: 'Treasury vault', assets: { USDC: '1250000', ETH: '40' }, address: `0x${'0'.repeat(36)}1001`, incoming: [arrival(5, 'USDC', '50000', 2, `0x${'0'.repeat(36)}2002`, 'Customer payment')] }],
    ['DEMO-VAULT-2', { owner: '', name: 'Reserve vault', assets: { USDC: '0', ETH: '0' }, address: `0x${'0'.repeat(36)}1002` }],
  ]));
  const adapters: Adapters = { banking: bank, custody, screening: new DemoScreening(), rates: new DemoRates(), conversion: undefined, investment: undefined, chains: new Map([['ethereum', new DemoChain('ethereum', custody)]]) };
  /** The operator's step at a real provider: recording which institution owns each account. */
  const assign = (organizationId: string) => { for (const h of [...bank.holdings.values(), ...custody.holdings.values()]) h.owner = organizationId; };
  return { clock, adapters, assign };
}
export type DemoProviders = ReturnType<typeof demoProviders>;
