'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { api } from '@/lib/api';
import { dateTime, KIND, quantity, usd } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Account, Counterparty, Integrations, Network, Tx } from '@/lib/types';
import { type Column, Empty, type Field, FormDialog, Notice, Status, Table } from './ui';

export const txColumns: Column<Tx>[] = [
  { head: 'Reference', cell: (t) => <Link href={`/transactions/${t.id}`} className="num whitespace-nowrap text-accent hover:underline">{t.reference}</Link> },
  { head: 'Type', cell: (t) => KIND[t.kind] }, { head: 'To', cell: (t) => t.destination.name }, { head: 'Status', cell: (t) => <Status value={t.status} /> },
  { head: 'Amount', right: true, cell: (t) => `${quantity(t.amount, t.asset)} ${t.asset}` }, { head: 'USD value', right: true, cell: (t) => usd(t.usdValue) }, { head: 'Started', cell: (t) => <span className="whitespace-nowrap text-muted">{dateTime(t.createdAt)}</span> },
];
export function TxTable({ rows, empty = 'No transactions yet', compact }: { rows: Tx[]; empty?: string; compact?: boolean }) {
  return <Table rows={rows} columns={compact ? txColumns.filter((c) => c.head !== 'USD value' && c.head !== 'Type') : txColumns} keyOf={(t) => t.id} empty={<Empty title={empty} />} />;
}

const OWN = 'own:';
type Kind = 'FIAT_PAYMENT' | 'CRYPTO_WITHDRAWAL' | 'CONVERSION' | 'INVESTMENT_REDEMPTION';
const NEED: Record<Kind, string> = { FIAT_PAYMENT: 'banking', CRYPTO_WITHDRAWAL: 'custody', CONVERSION: 'conversion', INVESTMENT_REDEMPTION: 'investment' };
const LABEL: Record<Kind, string> = { FIAT_PAYMENT: 'New payment', CRYPTO_WITHDRAWAL: 'New withdrawal', CONVERSION: 'New conversion', INVESTMENT_REDEMPTION: 'Request redemption' };

/** Hidden for roles that cannot start transactions. Disabled, with the reason, when no provider is connected. */
export function NewTransaction({ kind }: { kind: Kind }) {
  const { can, me } = useSession();
  const router = useRouter();
  const allowed = can('transactions:initiate');
  const accounts = useApi<Account[]>(allowed ? '/accounts' : null).data ?? [];
  const parties = useApi<Counterparty[]>(allowed ? '/counterparties' : null).data ?? [];
  const networks = useApi<Network[]>(allowed ? '/integrations/networks' : null).data ?? [];
  const connected = useApi<Integrations>('/integrations').data?.providers.find((p) => p.capability === NEED[kind])?.connected;
  // One key per opened form: pressing the button twice, or retrying after a timeout, cannot create two transactions.
  const [key, setKey] = useState(() => crypto.randomUUID());
  if (!allowed) return null;
  if (!connected) return <span title="No provider is connected for this. See Settings, Integrations."><FormDialog label={LABEL[kind]} title="" disabled fields={[]} submit="" action={async () => undefined} /></span>;

  const verified = accounts.filter((a) => a.verification === 'VERIFIED');
  const external = kind === 'FIAT_PAYMENT' || kind === 'CRYPTO_WITHDRAWAL';
  const sources = verified.filter((a) => (kind === 'FIAT_PAYMENT' ? a.kind === 'BANK' : kind === 'CRYPTO_WITHDRAWAL' ? a.kind === 'CUSTODY_WALLET' : kind === 'CONVERSION' ? ['BANK', 'CUSTODY_WALLET'].includes(a.kind) : a.kind === 'INVESTMENT'));
  const opts = (xs: string[]) => xs.map((x): [string, string] => [x, x]);
  const fields = (v: Record<string, string>): Field[] => {
    const src = sources.find((a) => a.id === v.sourceAccountId);
    const assets = src?.kind === 'BANK' ? [src.currency!] : src?.kind === 'INVESTMENT' ? src.balances.map((b) => b.asset) : (networks.find((n) => n.id === src?.network)?.assets ?? []);
    const payees = parties.filter((c) => c.status === 'APPROVED' && c.kind === (kind === 'FIAT_PAYMENT' ? 'BANK' : 'CRYPTO') && (!src || (kind === 'FIAT_PAYMENT' ? c.currency === src.currency : c.network === src.network)));
    // Between the institution's own wallets. The server refuses it outside test networks.
    const own = kind === 'CRYPTO_WITHDRAWAL' && me?.environment === 'sandbox' ? verified.filter((a) => a.kind === 'CUSTODY_WALLET' && a.address && a.id !== v.sourceAccountId && (!src || a.network === src.network)) : [];
    return [
      { name: 'sourceAccountId', label: 'From', type: 'select', options: sources.map((a) => [a.id, a.label]) },
      external ? { name: 'counterpartyId', label: 'To', type: 'select', options: [...own.map((a): [string, string] => [OWN + a.id, `Your wallet: ${a.label}`]), ...payees.map((c): [string, string] => [c.id, `${c.name} (${c.country})`])], hint: own.length ? 'Your own wallets and approved counterparties on the same network.' : 'Approved counterparties that can receive from this account.' } : { name: 'destinationAccountId', label: 'Into', type: 'select', options: verified.filter((a) => a.id !== v.sourceAccountId && a.kind !== 'WATCH_WALLET').map((a) => [a.id, a.label]) },
      { name: 'asset', label: 'Asset', type: 'select', options: opts(assets), initial: assets.length === 1 ? assets[0] : '' },
      ...(external ? [] : [{ name: 'targetAsset', label: 'Receive', type: 'select' as const, options: opts(kind === 'CONVERSION' ? ['USD', 'EUR', 'USDC', 'USDT'] : ['USD', 'EUR']) }]),
      { name: 'amount', label: 'Amount', placeholder: '0.00', hint: 'Digits and a decimal point, without thousands separators.' },
      { name: 'purpose', label: 'Purpose', type: 'textarea', minLength: 5, hint: 'Seen by approvers and compliance.' },
    ];
  };
  return <FormDialog variant="primary" label={LABEL[kind]} title={LABEL[kind]} submit="Submit for checks" fields={fields} action={async ({ counterpartyId, ...v }) => {
    const to = counterpartyId?.startsWith(OWN) ? { destinationAccountId: counterpartyId.slice(OWN.length) } : counterpartyId ? { counterpartyId } : {};
    const t = await api<Tx>('POST', '/transactions', { kind, ...v, ...to }, { 'Idempotency-Key': key });
    setKey(crypto.randomUUID());
    router.push(`/transactions/${t.id}`);
  }}><Notice>Submitting runs verification and compliance checks. Money moves only after someone else approves.</Notice></FormDialog>;
}
