import { requestJson } from '../../common/http.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { RatesPort } from '../ports.js';

const TTL_MS = 60_000;

/** Public Coinbase reference rates. For valuation and thresholds only, never an execution price. */
export class CoinbaseRatesAdapter implements RatesPort {
  readonly info = { key: 'coinbase_rates', name: 'Coinbase reference rates', capability: 'rates' as const };
  private cached?: { at: number; rates: Promise<Record<string, string>> };
  constructor(private readonly base = 'https://api.coinbase.com') {}

  async usdPrice(asset: string): Promise<Prisma.Decimal | null> {
    if (asset === 'USD') return new Prisma.Decimal(1);
    try {
      const perUsd = (await this.rates())[asset];
      const n = perUsd ? new Prisma.Decimal(perUsd) : null;
      return n?.gt(0) ? new Prisma.Decimal(1).div(n) : null;
    } catch {
      return null; // Unknown value. Callers hold the transaction rather than guess.
    }
  }

  private rates() {
    if (!this.cached || Date.now() - this.cached.at > TTL_MS) {
      const rates = requestJson<{ data: { rates: Record<string, string> } }>(this.info.name, `${this.base}/v2/exchange-rates?currency=USD`, {}, { timeoutMs: 8000 }).then((r) => r.body.data.rates);
      const entry = { at: Date.now(), rates };
      rates.catch(() => { if (this.cached === entry) this.cached = undefined; });
      this.cached = entry;
    }
    return this.cached.rates;
  }
}
