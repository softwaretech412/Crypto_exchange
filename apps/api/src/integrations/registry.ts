import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { AppError } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';
import type { TransactionKind } from '../generated/prisma/client.js';
import { BitcoinAdapter, EvmAdapter, SolanaAdapter } from './chains/chain.adapters.js';
import { FireblocksAdapter } from './fireblocks/fireblocks.adapter.js';
import { ModernTreasuryAdapter } from './modern-treasury/modern-treasury.adapter.js';
import { NETWORKS } from './networks.js';
import { OpenSanctionsAdapter } from './opensanctions/opensanctions.adapter.js';
import type { BankingPort, ChainPort, ConversionPort, CustodyPort, InvestmentPort, RatesPort, ScreeningPort, TransferPort } from './ports.js';
import { CoinbaseRatesAdapter } from './rates/coinbase-rates.adapter.js';

export interface Adapters {
  banking?: BankingPort;
  custody?: CustodyPort;
  conversion?: ConversionPort;
  investment?: InvestmentPort;
  screening?: ScreeningPort;
  rates?: RatesPort;
  chains: Map<string, ChainPort>;
}
export const ADAPTERS = Symbol('ADAPTERS');

/** Builds adapters only for providers that are configured. There is no simulated fallback. */
export function buildAdapters(env: Env): Adapters {
  const chains = new Map<string, ChainPort>();
  if (env.ETHEREUM_RPC_URL) chains.set('ethereum', new EvmAdapter('ethereum', env.ETHEREUM_RPC_URL, env));
  if (env.POLYGON_RPC_URL) chains.set('polygon', new EvmAdapter('polygon', env.POLYGON_RPC_URL, env));
  if (env.BSC_RPC_URL) chains.set('bsc', new EvmAdapter('bsc', env.BSC_RPC_URL, env));
  if (env.BITCOIN_ESPLORA_URL) chains.set('bitcoin', new BitcoinAdapter('bitcoin', env.BITCOIN_ESPLORA_URL.replace(/\/$/, ''), env));
  if (env.SOLANA_RPC_URL) chains.set('solana', new SolanaAdapter('solana', env.SOLANA_RPC_URL, env));
  return {
    banking: env.MODERN_TREASURY_ORG_ID && env.MODERN_TREASURY_API_KEY ? new ModernTreasuryAdapter(env) : undefined,
    custody: env.FIREBLOCKS_API_KEY && env.FIREBLOCKS_SECRET_KEY_PATH && env.FIREBLOCKS_BASE_URL ? new FireblocksAdapter(env) : undefined,
    screening: env.OPENSANCTIONS_API_KEY ? new OpenSanctionsAdapter(env.OPENSANCTIONS_API_KEY) : undefined,
    rates: env.RATES_PROVIDER ? new CoinbaseRatesAdapter() : undefined,
    chains,
  };
}

@Injectable()
export class Integrations {
  constructor(@Inject(ADAPTERS) readonly adapters: Adapters, @Inject(ENV) private readonly env: Env) {}

  require<K extends Exclude<keyof Adapters, 'chains'>>(k: K): NonNullable<Adapters[K]> {
    const a = this.adapters[k];
    if (!a) throw new AppError(503, 'INTEGRATION_NOT_CONFIGURED', `No ${k} provider is connected`);
    return a;
  }
  chain(network: string): ChainPort {
    const c = this.adapters.chains.get(network);
    if (!c) throw new AppError(503, 'INTEGRATION_NOT_CONFIGURED', `No ${network} node is connected`);
    return c;
  }
  executor(kind: TransactionKind): TransferPort {
    return this.require(({ FIAT_PAYMENT: 'banking', CRYPTO_WITHDRAWAL: 'custody', CONVERSION: 'conversion', INVESTMENT_REDEMPTION: 'investment' } as const)[kind]);
  }

  describe() {
    const a = this.adapters;
    const row = (capability: string, label: string, p?: { info: { name: string } }) => ({ capability, label, provider: p?.info.name ?? null, connected: !!p });
    return {
      environment: this.env.APP_ENV,
      providers: [
        row('banking', 'Banking and payments', a.banking), row('custody', 'Digital asset custody', a.custody), row('conversion', 'Fiat and stablecoin conversion', a.conversion),
        row('investment', 'Investment custodian', a.investment), row('screening', 'Sanctions and PEP screening', a.screening), row('rates', 'Reference rates', a.rates),
      ],
    };
  }

  /** Live reading from each node. */
  networks() {
    return Promise.all(NETWORKS.map(async (n) => {
      const base = { id: n.id, name: n.name, label: n.label[this.env.APP_ENV], confirmations: n.confirmations, assets: n.tokens[this.env.APP_ENV].map((t) => t.asset) };
      const chain = this.adapters.chains.get(n.id);
      if (!chain) return { ...base, state: 'NOT_CONNECTED' as const };
      try {
        return { ...base, state: 'ONLINE' as const, ...(await chain.status()) };
      } catch (e) {
        return { ...base, state: 'ERROR' as const, error: (e as Error).message };
      }
    }));
  }
}

@Global()
@Module({ providers: [{ provide: ADAPTERS, useFactory: buildAdapters, inject: [ENV] }, Integrations], exports: [Integrations] })
export class IntegrationsModule {}
