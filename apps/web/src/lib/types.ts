export interface Balance { id: string; asset: string; total: string; available: string; source: string; asOf: string; receivedAt: string }
export interface Account { id: string; kind: string; label: string; provider: string; externalId: string; currency: string | null; network: string | null; address: string | null; verification: string; verificationDetail: string | null; balances: Balance[]; ownershipMessage?: string }
export interface Counterparty { id: string; kind: 'BANK' | 'CRYPTO'; name: string; country: string; currency: string | null; network: string | null; address: string | null; externalAccountId: string | null; status: string; createdById: string }
export interface Tx {
  id: string; reference: string; kind: string; status: string; statusReason: string | null; asset: string; amount: string; targetAsset: string | null; usdValue: string | null; purpose: string; requiredApprovals: number; createdAt: string; settledAt: string | null;
  destination: { name: string; country?: string; network?: string; value: string }; provider: string; providerRef: string | null; chainTxHash: string | null; settlementEvidence: Record<string, unknown> | null;
  sourceAccount: { id: string; label: string }; initiatedBy: { id: string; fullName: string };
}
export interface Check { id: string; check: string; outcome: string; detail: string; evidence?: { matches?: { name: string; score: number; topics: string[] }[] } }
export interface TxDetail extends Tx {
  events: { id: string; toStatus: string; note: string | null; createdAt: string }[]; approvals: { id: string; userId: string; approved: boolean; note: string | null; createdAt: string; user: { fullName: string } }[]; checks: Check[];
  journals: { id: string; kind: string; lines: { id: string; account: string; asset: string; amount: string }[] }[]; returnEvidence: unknown; exceptions: { id: string; type: string; detail: string; status: string }[];
}
export interface Position { accountId: string; account: string; kind: string; network: string | null; verified: boolean; asset: string; total: string; available: string; committed: string; usdValue: string | null; source: string; asOf: string; receivedAt: string }
export interface Treasury {
  totals: { portfolioUsd: string | null; fiatUsd: string | null; digitalUsd: string | null; investmentUsd: string | null; unpriced: string[] };
  byAsset: { asset: string; total: string; available: string; committed: string; usdValue: string | null }[]; positions: Position[]; statuses: Record<string, number>;
  activity: { day: string; kind: string; count: number; usd: string }[]; exceptions: { id: string; type: string; detail: string; transactionId: string; createdAt: string; transaction: { reference: string } }[];
}
export interface Deposit { id: string; asset: string; amount: string; usdValue: string | null; sender: string | null; description: string | null; isReturn: boolean; ownWallet: string | null; externalId: string; occurredAt: string; account: { label: string; network: string | null } }
export interface Integrations { environment: string; providers: { capability: string; label: string; provider: string | null; connected: boolean }[] }
export interface Network { id: string; name: string; label: string; state: string; height?: string; confirmations: number; assets: string[]; error?: string; feeEstimate?: { asset: string; amount: string; basis: string } }
