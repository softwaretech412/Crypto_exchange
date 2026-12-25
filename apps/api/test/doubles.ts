// Stand-ins for external providers. They exist only here and are never part of the application build.
import { ProviderError } from '../src/common/errors.js';
import { Prisma } from '../src/generated/prisma/client.js';
import type { BankingPort, ChainPort, ChainTransfer, CustodyPort, ReportedBalance, ScreeningMatch, ScreeningPort, SubmitRequest, TransferState } from '../src/integrations/ports.js';

export const dec = (v: string | number) => new Prisma.Decimal(v);

class TransferDouble {
  submitted: SubmitRequest[] = [];
  states = new Map<string, TransferState>();
  failNext?: ProviderError;
  /** Accepts the transfer but loses the response. */
  loseNextResponse = false;
  owner = '';
  balance: string | null = '1000000';
  /** When the reported balance was true. Banks can serve an old report. */
  asOf?: Date;

  submit(req: SubmitRequest) {
    if (this.failNext) { const e = this.failNext; this.failNext = undefined; return Promise.reject(e); }
    if (this.states.has(req.id)) return Promise.reject(new Error('DUPLICATE SUBMISSION'));
    this.submitted.push(req);
    this.states.set(req.id, { providerRef: `prov-${this.submitted.length}`, providerStatus: 'processing', state: 'PENDING', reconciled: false });
    if (this.loseNextResponse) { this.loseNextResponse = false; return Promise.reject(new ProviderError('Double', 'UNKNOWN', 'timeout')); }
    return Promise.resolve({ providerRef: `prov-${this.submitted.length}` });
  }
  lookup(id: string) { return Promise.resolve(this.states.get(id) ?? null); }
  set(id: string, s: Partial<TransferState>) { this.states.set(id, { ...this.states.get(id)!, ...s }); }
  protected report(asset: string): Promise<ReportedBalance[]> {
    if (this.balance === null) return Promise.reject(new ProviderError('Double', 'UNKNOWN', 'down'));
    return Promise.resolve([{ asset, total: dec(this.balance), available: dec(this.balance), asOf: this.asOf ?? new Date(), ref: 'r1' }]);
  }
}
export class BankDouble extends TransferDouble implements BankingPort {
  readonly info = { key: 'bank_double', name: 'Bank double', capability: 'banking' as const };
  verifyAccount() { return Promise.resolve({ ownerTag: this.owner, currency: 'USD', displayName: 'Operating' }); }
  getBalances() { return this.report('USD'); }
}
export class CustodyDouble extends TransferDouble implements CustodyPort {
  readonly info = { key: 'custody_double', name: 'Custody double', capability: 'custody' as const };
  createWallet() { return Promise.resolve({ externalId: '7' }); }
  verifyAccount() { return Promise.resolve({ ownerTag: this.owner, address: '0x000000000000000000000000000000000000dEaD', displayName: 'Vault' }); }
  getBalances() { return this.report('USDC'); }
}
export class ChainDouble implements ChainPort {
  readonly network = 'ethereum';
  transfer: ChainTransfer = { found: false, final: false, success: false, confirmations: 0, matches: false };
  status() { return Promise.resolve({ height: '1', feeEstimate: { asset: 'ETH', amount: dec('0.001'), basis: 'double' } }); }
  getBalances() { return Promise.resolve([{ asset: 'ETH', total: dec(5), available: dec(5), asOf: new Date(), ref: '1' }]); }
  inspectTransfer() { return Promise.resolve(this.transfer); }
}
export class ScreeningDouble implements ScreeningPort {
  readonly info = { key: 'screening_double', name: 'Screening double', capability: 'screening' as const };
  matches: ScreeningMatch[] = [];
  down = false;
  screen() { return this.down ? Promise.reject(new ProviderError('Double', 'UNKNOWN', 'down')) : Promise.resolve({ matches: this.matches, checkedAt: new Date() }); }
}
export class RatesDouble {
  readonly info = { key: 'rates_double', name: 'Rates double', capability: 'rates' as const };
  prices: Record<string, string> = { USD: '1', USDC: '1', EUR: '1.1', ETH: '2500' };
  usdPrice(a: string) { return Promise.resolve(this.prices[a] ? dec(this.prices[a]) : null); }
}
