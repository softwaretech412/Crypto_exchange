import type { Prisma } from '../generated/prisma/client.js';
import type { CounterpartyKind, PartyType } from '../generated/prisma/client.js';

type Decimal = Prisma.Decimal;

/**
 * Contracts between the platform and the outside world. Business code imports only this file.
 * An adapter reports what the provider said. It must never infer or invent success.
 */
export interface ProviderInfo {
  key: string;
  name: string;
  capability: 'banking' | 'custody' | 'conversion' | 'investment' | 'screening' | 'rates';
}

export interface ReportedBalance {
  asset: string;
  total: Decimal;
  available: Decimal;
  asOf: Date;
  /** Provider's report ID or block height. */
  ref?: string;
}

/** Money that arrived and is final: posted by the bank, or past the network's confirmation depth. */
export interface IncomingTransfer {
  externalId: string;
  asset: string;
  amount: Decimal;
  occurredAt: Date;
  sender?: string;
  description?: string;
  /** The provider says it is one of our own payments coming back. */
  isReturn?: boolean;
}
/** Reads what arrived after `cursor`. The first read of a blockchain account only sets the starting point. */
export interface IncomingPage { items: IncomingTransfer[]; cursor: string }

export interface VerifiedAccount {
  /** Organization ID that the operator recorded on the account at the provider. Proves tenancy. */
  ownerTag: string | null;
  currency?: string;
  address?: string;
  displayName: string;
}

export interface SubmitRequest {
  /** Our transaction ID: the provider's idempotency key and external reference. */
  id: string;
  reference: string;
  asset: string;
  amount: Decimal;
  sourceExternalId: string;
  network?: string;
  /** Provider's payee ID (bank) or address (chain). */
  destination: string;
  targetAsset?: string;
  /** True when it crosses a border or is otherwise not a domestic payment. */
  crossBorder: boolean;
}

export interface TransferState {
  providerRef: string;
  state: 'PENDING' | 'SETTLED' | 'FAILED' | 'RETURNED';
  /** Raw provider status, kept as evidence. */
  providerStatus: string;
  reason?: string;
  /** Matched to an independent record, e.g. the bank statement. */
  reconciled: boolean;
  chainTxHash?: string;
  /** Set only when the provider confirms the money is back in the account. May be less than was sent. */
  returned?: { asset: string; amount: Decimal; ref: string };
  /** Conversions only: what actually arrived. */
  received?: { asset: string; amount: Decimal };
  fee?: { asset: string; amount: Decimal };
}

export interface TransferPort {
  readonly info: ProviderInfo;
  submit(req: SubmitRequest): Promise<{ providerRef: string }>;
  /** Finds a transfer by our ID. Null only if the provider positively has no such transfer. */
  lookup(id: string): Promise<TransferState | null>;
}

export interface BankingPort extends TransferPort {
  verifyAccount(externalId: string): Promise<VerifiedAccount>;
  getBalances(externalId: string): Promise<ReportedBalance[]>;
  /** `since` is when the account was connected. Items can repeat between reads; their IDs do not change. */
  listIncoming(externalId: string, cursor: string | null, since: Date): Promise<IncomingPage>;
}
export interface CustodyPort extends TransferPort {
  createWallet(name: string, ownerTag: string, network: string): Promise<{ externalId: string }>;
  verifyAccount(externalId: string, network: string): Promise<VerifiedAccount>;
  getBalances(externalId: string, network: string): Promise<ReportedBalance[]>;
}
/** No adapter ships yet: needs a contract with an authorised conversion provider. */
export type ConversionPort = TransferPort;
/** No adapter ships yet: one adapter per custodian, because no common API exists. */
export interface InvestmentPort extends TransferPort {
  verifyAccount(externalId: string): Promise<VerifiedAccount>;
  getBalances(externalId: string): Promise<ReportedBalance[]>;
}

export interface ScreeningSubject {
  partyType: PartyType;
  name: string;
  country: string;
  birthDate?: string;
  kind?: CounterpartyKind;
  address?: string;
}
export interface ScreeningMatch { id: string; name: string; score: number; topics: string[] }
export interface ScreeningPort {
  readonly info: ProviderInfo;
  screen(subject: ScreeningSubject): Promise<{ matches: ScreeningMatch[]; checkedAt: Date }>;
}

export interface RatesPort {
  readonly info: ProviderInfo;
  /** USD per unit, or null if there is no quote. */
  usdPrice(asset: string): Promise<Decimal | null>;
}

export interface ChainTransfer {
  found: boolean;
  /** Enough confirmations that reversal is not a practical risk. */
  final: boolean;
  success: boolean;
  confirmations: number;
  /** The expected asset, amount and recipient are what the chain recorded. */
  matches: boolean;
  block?: string;
}
export interface ChainPort {
  readonly network: string;
  status(): Promise<{ height: string; feeEstimate: { asset: string; amount: Decimal; basis: string } }>;
  getBalances(address: string): Promise<ReportedBalance[]>;
  /** On Ethereum-type networks this covers tokens only: nodes keep no list of ETH, POL or BNB arrivals. */
  listIncoming(address: string, cursor: string | null): Promise<IncomingPage>;
  inspectTransfer(hash: string, expected: { asset: string; amount: Decimal; to: string }): Promise<ChainTransfer>;
}
