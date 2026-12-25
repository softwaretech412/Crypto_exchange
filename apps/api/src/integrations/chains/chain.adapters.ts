import { getAddress } from 'viem';
import { ProviderError } from '../../common/errors.js';
import { requestJson } from '../../common/http.js';
import type { Env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import { network, type NetworkDef, token, type Token } from '../networks.js';
import type { ChainPort, ChainTransfer, ReportedBalance } from '../ports.js';

const { Decimal } = Prisma;
type Decimal = Prisma.Decimal;
const units = (raw: bigint | string | number, decimals: number) => new Decimal(raw.toString()).div(new Decimal(10).pow(decimals));
const ABSENT: ChainTransfer = { found: false, final: false, success: false, confirmations: 0, matches: false };

abstract class ChainAdapter implements ChainPort {
  readonly network: string;
  protected readonly def: NetworkDef;
  private identity?: Promise<void>;

  constructor(id: string, protected readonly url: string, protected readonly env: Env) {
    this.network = id;
    this.def = network(id);
  }
  protected abstract nodeIdentity(): Promise<string>;
  abstract status(): ReturnType<ChainPort['status']>;
  abstract getBalances(address: string): Promise<ReportedBalance[]>;
  abstract inspectTransfer(hash: string, e: { asset: string; amount: Decimal; to: string }): Promise<ChainTransfer>;

  /** Confirms once that the node serves the chain this environment expects. */
  protected ready(): Promise<void> {
    this.identity ??= this.nodeIdentity().then((id) => {
      if (!this.def.identity[this.env.APP_ENV].includes(id))
        throw new ProviderError(this.def.name, 'REJECTED', `node is on chain ${id}, not allowed in ${this.env.APP_ENV}`);
    }).catch((e: unknown) => { this.identity = undefined; throw e; });
    return this.identity;
  }
  protected get tokens() { return this.def.tokens[this.env.APP_ENV]; }

  protected async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const { body } = await requestJson<{ result?: T; error?: { message: string } }>(this.def.name, this.url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (body.error || body.result === undefined) throw new ProviderError(this.def.name, 'UNKNOWN', body.error?.message ?? 'empty RPC result');
    return body.result;
  }
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (address: string) => address.toLowerCase().replace('0x', '').padStart(64, '0');

export class EvmAdapter extends ChainAdapter {
  protected nodeIdentity() { return this.rpc<string>('eth_chainId', []).then((h) => BigInt(h).toString()); }

  async status() {
    await this.ready();
    const [height, gas] = await Promise.all([this.rpc<string>('eth_blockNumber', []), this.rpc<string>('eth_gasPrice', [])]);
    return { height: BigInt(height).toString(), feeEstimate: { asset: this.tokens[0]!.asset, amount: units(BigInt(gas) * 21_000n, 18), basis: 'native transfer, 21,000 gas' } };
  }

  async getBalances(address: string) {
    await this.ready();
    // One block for every read, so the figures are consistent with each other.
    const block = await this.rpc<string>('eth_blockNumber', []);
    const asOf = new Date();
    return Promise.all(this.tokens.map(async (t) => {
      const raw = t.contract
        ? await this.rpc<string>('eth_call', [{ to: t.contract, data: `0x70a08231${pad(address)}` }, block])
        : await this.rpc<string>('eth_getBalance', [address, block]);
      if (raw === '0x') throw new ProviderError(this.def.name, 'REJECTED', `${t.asset} contract did not answer`);
      const amount = units(BigInt(raw), t.decimals);
      return { asset: t.asset, total: amount, available: amount, asOf, ref: BigInt(block).toString() };
    }));
  }

  /** Reads decimals from the contract itself, to prove the registry is right. */
  async tokenDecimals(t: Token) {
    await this.ready();
    return Number(BigInt(await this.rpc<string>('eth_call', [{ to: t.contract, data: '0x313ce567' }, 'latest'])));
  }

  async inspectTransfer(hash: string, e: { asset: string; amount: Decimal; to: string }) {
    await this.ready();
    type Receipt = { status: string; blockNumber: string; logs: { address: string; topics: string[]; data: string }[] } | null;
    const [receipt, tx, head] = await Promise.all([
      this.rpc<Receipt>('eth_getTransactionReceipt', [hash]),
      this.rpc<{ to: string | null; value: string } | null>('eth_getTransactionByHash', [hash]),
      this.rpc<string>('eth_blockNumber', []),
    ]);
    if (!receipt || !tx) return ABSENT;
    const t = token(this.network, this.env.APP_ENV, e.asset);
    const want = BigInt(e.amount.mul(new Decimal(10).pow(t.decimals)).toFixed(0));
    const matches = t.contract
      ? receipt.logs.some((l) => l.address.toLowerCase() === t.contract!.toLowerCase() && l.topics[0] === TRANSFER_TOPIC && l.topics[2] === `0x${pad(e.to)}` && BigInt(l.data) === want)
      : !!tx.to && getAddress(tx.to) === getAddress(e.to) && BigInt(tx.value) === want;
    const confirmations = Number(BigInt(head) - BigInt(receipt.blockNumber)) + 1;
    return { found: true, success: BigInt(receipt.status) === 1n, confirmations, final: confirmations >= this.def.confirmations, matches, block: BigInt(receipt.blockNumber).toString() };
  }
}

/** Bitcoin through an Esplora HTTP API (Blockstream or mempool.space, or self-hosted). */
export class BitcoinAdapter extends ChainAdapter {
  private async text(path: string) {
    const res = await fetch(this.url + path, { signal: AbortSignal.timeout(15_000) }).catch((e: Error) => { throw new ProviderError(this.def.name, 'UNKNOWN', e.name); });
    if (!res.ok) throw new ProviderError(this.def.name, 'UNKNOWN', `HTTP ${res.status}`);
    return (await res.text()).trim();
  }
  protected nodeIdentity() { return this.text('/block-height/0'); }

  async status() {
    await this.ready();
    const [height, fees] = await Promise.all([this.text('/blocks/tip/height'), requestJson<Record<string, number>>(this.def.name, `${this.url}/fee-estimates`)]);
    const rate = fees.body['6'] ?? 1;
    return { height, feeEstimate: { asset: 'BTC', amount: units(Math.ceil(rate * 141), 8), basis: `141 vB at ${rate.toFixed(1)} sat/vB, six-block target` } };
  }

  async getBalances(address: string) {
    await this.ready();
    type Stats = { funded_txo_sum: number; spent_txo_sum: number };
    const [height, { body }] = await Promise.all([this.text('/blocks/tip/height'), requestJson<{ chain_stats: Stats }>(this.def.name, `${this.url}/address/${address}`)]);
    const amount = units(body.chain_stats.funded_txo_sum - body.chain_stats.spent_txo_sum, 8); // Confirmed only.
    return [{ asset: 'BTC', total: amount, available: amount, asOf: new Date(), ref: height }];
  }

  async inspectTransfer(hash: string, e: { asset: string; amount: Decimal; to: string }) {
    await this.ready();
    type BtcTx = { vout: { scriptpubkey_address?: string; value: number }[]; status: { confirmed: boolean; block_height?: number } };
    const res = await requestJson<BtcTx>(this.def.name, `${this.url}/tx/${encodeURIComponent(hash)}`, {}, { allow: [404] }).catch((err: unknown) => {
      if (err instanceof ProviderError && err.message.includes('not JSON')) return null; // Esplora answers "not found" in plain text.
      throw err;
    });
    if (!res || res.status === 404) return ABSENT;
    const { body: tx } = res;
    const confirmations = tx.status.confirmed ? Number(await this.text('/blocks/tip/height')) - tx.status.block_height! + 1 : 0;
    const paid = tx.vout.filter((o) => o.scriptpubkey_address === e.to).reduce((s, o) => s + o.value, 0);
    return { found: true, success: tx.status.confirmed, confirmations, final: confirmations >= this.def.confirmations, matches: units(paid, 8).eq(e.amount), block: tx.status.block_height?.toString() };
  }
}

export class SolanaAdapter extends ChainAdapter {
  protected nodeIdentity() { return this.rpc<string>('getGenesisHash', []); }

  async status() {
    await this.ready();
    const height = await this.rpc<number>('getSlot', [{ commitment: 'finalized' }]);
    return { height: height.toString(), feeEstimate: { asset: 'SOL', amount: units(5000, 9), basis: 'one signature, no priority fee' } };
  }

  async getBalances(address: string) {
    await this.ready();
    const at = { commitment: 'finalized' };
    return Promise.all(this.tokens.map(async (t) => {
      let raw = 0n;
      let slot: number;
      if (t.contract) {
        type Accounts = { context: { slot: number }; value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] };
        const r = await this.rpc<Accounts>('getTokenAccountsByOwner', [address, { mint: t.contract }, { ...at, encoding: 'jsonParsed' }]);
        raw = r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
        slot = r.context.slot;
      } else {
        const r = await this.rpc<{ context: { slot: number }; value: number }>('getBalance', [address, at]);
        raw = BigInt(r.value);
        slot = r.context.slot;
      }
      const amount = units(raw, t.decimals);
      return { asset: t.asset, total: amount, available: amount, asOf: new Date(), ref: slot.toString() };
    }));
  }

  async inspectTransfer(hash: string, e: { asset: string; amount: Decimal; to: string }) {
    await this.ready();
    type Bal = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
    type SolTx = { slot: number; meta: { err: unknown; preBalances: number[]; postBalances: number[]; preTokenBalances?: Bal[]; postTokenBalances?: Bal[] }; transaction: { message: { accountKeys: { pubkey: string }[] } } };
    const tx = await this.rpc<SolTx | null>('getTransaction', [hash, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
    if (!tx) return ABSENT;
    const t = token(this.network, this.env.APP_ENV, e.asset);
    let delta: bigint;
    if (t.contract) {
      const sum = (b?: Bal[]) => (b ?? []).filter((x) => x.mint === t.contract && x.owner === e.to).reduce((s, x) => s + BigInt(x.uiTokenAmount.amount), 0n);
      delta = sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
    } else {
      const i = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === e.to);
      delta = i < 0 ? 0n : BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!);
    }
    // Requested at "finalized", so presence means final.
    return { found: true, success: tx.meta.err === null, confirmations: this.def.confirmations, final: true, matches: units(delta, t.decimals).eq(e.amount), block: tx.slot.toString() };
  }
}
