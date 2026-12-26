// Stand-ins for external providers. They exist only here and are never part of the application build.
import { createServer } from 'node:net';
import { ProviderError } from '../src/common/errors.js';
import { Prisma } from '../src/generated/prisma/client.js';
import type { BankingPort, ChainPort, ChainTransfer, CustodyPort, IncomingPage, IncomingTransfer, ReportedBalance, ScreeningMatch, ScreeningPort, SubmitRequest, TransferState } from '../src/integrations/ports.js';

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
  incoming: IncomingTransfer[] = [];
  listIncoming(): Promise<IncomingPage> { return Promise.resolve({ items: this.incoming, cursor: '2026-12-25' }); }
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
  incoming: IncomingTransfer[] = [];
  /** Like the real one: the first read only sets the starting point. */
  listIncoming(_: string, cursor: string | null): Promise<IncomingPage> { return Promise.resolve({ items: cursor === null ? [] : this.incoming, cursor: String(Number(cursor ?? 0) + 1) }); }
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

/** A mail server that keeps what it is given. */
export async function mailDouble() {
  const mails: { to: string; subject: string; text: string }[] = [];
  const box = { mails, refuse: false, url: '', close: () => server.close(), find: (to: string) => mails.filter((m) => m.to === to).at(-1) };
  const server = createServer((s) => {
    let buffer = '';
    let to = '';
    let data = false;
    s.write('220 test\r\n');
    s.on('error', () => undefined);
    s.on('data', (c) => {
      buffer += c.toString();
      for (;;) {
        const end = data ? '\r\n.\r\n' : '\r\n';
        const i = buffer.indexOf(end);
        if (i < 0) return;
        const part = buffer.slice(0, i);
        buffer = buffer.slice(i + end.length);
        if (data) {
          data = false;
          const [head = '', ...body] = part.split('\r\n\r\n');
          const text = body.join('\n\n').replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
          mails.push({ to, subject: /^Subject: (.*)$/m.exec(head)?.[1]?.trim() ?? '', text });
          s.write('250 ok\r\n');
        } else if (part.startsWith('RCPT')) { to = /<(.+?)>/.exec(part)![1]!; s.write(box.refuse ? '550 no\r\n' : '250 ok\r\n'); }
        else if (part === 'DATA') { data = true; s.write('354 go\r\n'); }
        else if (part === 'QUIT') s.end('221 bye\r\n');
        else s.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  box.url = `smtp://127.0.0.1:${(server.address() as { port: number }).port}`;
  return box;
}
