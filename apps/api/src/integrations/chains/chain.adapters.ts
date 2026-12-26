import { getAddress } from 'viem';
import { ProviderError } from '../../common/errors.js';
import { requestJson } from '../../common/http.js';
import type { Env } from '../../config/env.js';
import { Prisma } from '../../generated/prisma/client.js';
import { network, type NetworkDef, token, type Token } from '../networks.js';
import type { ChainPort, ChainTransfer, IncomingPage, IncomingTransfer, ReportedBalance } from '../ports.js';

const { Decimal } = Prisma;
type Decimal = Prisma.Decimal;
const units = (raw: bigint | string | number, decimals: number) => new Decimal(raw.toString()).div(new Decimal(10).pow(decimals));
const ABSENT: ChainTransfer = { found: false, final: false, success: false, confirmations: 0, matches: false };

/** Nodes limit how much one question may cover. What is left over is read next time. */
const LOG_RANGE = 1000n;
const LOG_CALLS = 10;
const MAX_BTC_PAGES = 40;
const MAX_SOLANA_TX = 100;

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
  abstract listIncoming(address: string, cursor: string | null): Promise<IncomingPage>;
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

  async listIncoming(address: string, cursor: string | null): Promise<IncomingPage> {
    await this.ready();
    const safe = BigInt(await this.rpc<string>('eth_blockNumber', [])) - BigInt(this.def.confirmations) + 1n;
    if (cursor === null) return { items: [], cursor: safe.toString() };
    const contracts = this.tokens.filter((t) => t.contract);
    const items: IncomingTransfer[] = [];
    const times = new Map<string, Date>();
    let done = BigInt(cursor);
    if (!contracts.length) return { items, cursor };
    type Log = { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string };
    for (let i = 0; i < LOG_CALLS && done < safe; i++) {
      const to = done + LOG_RANGE < safe ? done + LOG_RANGE : safe;
      const hex = (n: bigint) => `0x${n.toString(16)}`;
      const logs = await this.rpc<Log[]>('eth_getLogs', [{ fromBlock: hex(done + 1n), toBlock: hex(to), address: contracts.map((t) => t.contract), topics: [TRANSFER_TOPIC, null, `0x${pad(address)}`] }]);
      for (const l of logs) {
        const t = contracts.find((x) => x.contract!.toLowerCase() === l.address.toLowerCase())!;
        const from = getAddress(`0x${l.topics[1]!.slice(-40)}`);
        // Anyone can send empty transfers that imitate a known address, hoping it is copied later.
        if (BigInt(l.data) === 0n || from === getAddress(address)) continue;
        if (!times.has(l.blockNumber)) times.set(l.blockNumber, new Date(Number(BigInt((await this.rpc<{ timestamp: string }>('eth_getBlockByNumber', [l.blockNumber, false])).timestamp)) * 1000));
        items.push({ externalId: `${l.transactionHash}:${BigInt(l.logIndex)}`, asset: t.asset, amount: units(BigInt(l.data), t.decimals), sender: from, occurredAt: times.get(l.blockNumber)! });
      }
      done = to;
    }
    return { items, cursor: done.toString() };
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

  async listIncoming(address: string, cursor: string | null): Promise<IncomingPage> {
    await this.ready();
    const safe = Number(await this.text('/blocks/tip/height')) - this.def.confirmations + 1;
    if (cursor === null) return { items: [], cursor: String(safe) };
    type Out = { scriptpubkey_address?: string; value: number };
    type BtcTx = { txid: string; vin: { prevout: Out | null }[]; vout: Out[]; status: { block_height: number; block_time: number } };
    const items: IncomingTransfer[] = [];
    let last = '';
    for (let page = 0; page < MAX_BTC_PAGES; page++) {
      const { body } = await requestJson<BtcTx[]>(this.def.name, `${this.url}/address/${address}/txs/chain${last && `/${last}`}`); // Newest first.
      for (const tx of body) {
        const { block_height: height, block_time: time } = tx.status;
        if (height <= Number(cursor)) return { items, cursor: String(Math.max(safe, Number(cursor))) };
        if (height > safe) continue;
        const sum = (o: (Out | null)[]) => o.reduce((s, x) => s + (x?.scriptpubkey_address === address ? x.value : 0), 0);
        const net = sum(tx.vout) - sum(tx.vin.map((v) => v.prevout)); // Change from our own payment is not a deposit.
        if (net > 0) items.push({ externalId: tx.txid, asset: 'BTC', amount: units(net, 8), sender: tx.vin[0]?.prevout?.scriptpubkey_address, occurredAt: new Date(time * 1000) });
      }
      if (!body.length) return { items, cursor: String(Math.max(safe, Number(cursor))) };
      last = body.at(-1)!.txid;
    }
    throw new ProviderError(this.def.name, 'UNKNOWN', 'too many transactions to read at once');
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

type SolBal = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
type SolTx = { slot: number; blockTime?: number | null; meta: { err: unknown; preBalances: number[]; postBalances: number[]; preTokenBalances?: SolBal[]; postTokenBalances?: SolBal[] }; transaction: { message: { accountKeys: { pubkey: string }[] } } };
/** What `owner` gained in this transaction, in the asset's smallest unit. */
function gained(tx: SolTx, t: Token, owner: string): bigint {
  if (t.contract) {
    const sum = (b?: SolBal[]) => (b ?? []).filter((x) => x.mint === t.contract && x.owner === owner).reduce((s, x) => s + BigInt(x.uiTokenAmount.amount), 0n);
    return sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances);
  }
  const i = tx.transaction.message.accountKeys.findIndex((k) => k.pubkey === owner);
  return i < 0 ? 0n : BigInt(tx.meta.postBalances[i]!) - BigInt(tx.meta.preBalances[i]!);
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

  private transaction(hash: string) {
    return this.rpc<SolTx | null>('getTransaction', [hash, { commitment: 'finalized', encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
  }

  async listIncoming(address: string, cursor: string | null): Promise<IncomingPage> {
    await this.ready();
    const at = { commitment: 'finalized' };
    const head = await this.rpc<number>('getSlot', [at]);
    if (cursor === null) return { items: [], cursor: String(head) };
    // Token transfers name the token's own account, not the wallet, so those are read too.
    type Accounts = { value: { pubkey: string }[] };
    const places = [address];
    for (const t of this.tokens) if (t.contract) places.push(...(await this.rpc<Accounts>('getTokenAccountsByOwner', [address, { mint: t.contract }, { ...at, encoding: 'jsonParsed' }])).value.map((v) => v.pubkey));
    type Sig = { signature: string; slot: number; err: unknown };
    const found = new Map<string, Sig>();
    for (const place of places) {
      let before: string | undefined;
      for (;;) {
        const page = await this.rpc<Sig[]>('getSignaturesForAddress', [place, { ...at, limit: 1000, ...(before && { before }) }]); // Newest first.
        for (const x of page) if (x.slot > Number(cursor) && x.slot <= head) found.set(x.signature, x);
        if (page.length < 1000 || page.at(-1)!.slot <= Number(cursor)) break;
        before = page.at(-1)!.signature;
      }
    }
    const queue = [...found.values()].sort((a, b) => a.slot - b.slot);
    // Stops at a slot boundary, so nothing in a half-read slot is skipped next time.
    const last = queue[MAX_SOLANA_TX - 1]?.slot ?? head;
    const items: IncomingTransfer[] = [];
    for (const x of queue) {
      if (x.slot > last) break;
      if (x.err !== null) continue;
      const tx = await this.transaction(x.signature);
      if (!tx) throw new ProviderError(this.def.name, 'UNKNOWN', 'a listed transaction could not be read');
      for (const t of this.tokens) {
        const net = gained(tx, t, address);
        if (net > 0n) items.push({ externalId: `${x.signature}:${t.asset}`, asset: t.asset, amount: units(net, t.decimals), occurredAt: new Date((tx.blockTime ?? Date.now() / 1000) * 1000) });
      }
    }
    return { items, cursor: String(Math.max(last, Number(cursor))) };
  }

  async inspectTransfer(hash: string, e: { asset: string; amount: Decimal; to: string }) {
    await this.ready();
    const tx = await this.transaction(hash);
    if (!tx) return ABSENT;
    const t = token(this.network, this.env.APP_ENV, e.asset);
    const delta = gained(tx, t, e.to);
    // Requested at "finalized", so presence means final.
    return { found: true, success: tx.meta.err === null, confirmations: this.def.confirmations, final: true, matches: units(delta, t.decimals).eq(e.amount), block: tx.slot.toString() };
  }
}
