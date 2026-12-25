'use client';
import Link from 'next/link';
import { Empty, Load, PageHead, Panel, Status, Table } from '@/components/ui';
import { ago, dateTime, quantity, usd } from '@/lib/format';
import { useApi } from '@/lib/session';
import type { Treasury } from '@/lib/types';

export default function TreasuryPage() {
  const q = useApi<Treasury>('/treasury/overview', 60_000);
  return <><PageHead title="Treasury" /><Load q={q}>{(d) => <div className="space-y-4">
    <Panel flush title="Liquidity by asset" note="Verified accounts only. Committed means transactions in progress that have not left the balance yet."><Table rows={d.byAsset} keyOf={(r) => r.asset} empty={<Empty title="No verified balances yet">Connect an account, or prove ownership of a watched wallet.</Empty>} columns={[
      { head: 'Asset', cell: (r) => <span className="font-medium">{r.asset}</span> }, { head: 'Total', right: true, cell: (r) => quantity(r.total, r.asset) }, { head: 'Available', right: true, cell: (r) => quantity(r.available, r.asset) }, { head: 'Committed', right: true, cell: (r) => quantity(r.committed, r.asset) }, { head: 'USD value', right: true, cell: (r) => usd(r.usdValue) }]} /></Panel>
    <Panel flush title="Open exceptions" note="Something did not match. Platform staff work on these."><Table rows={d.exceptions} keyOf={(e) => e.id} empty={<Empty title="No open exceptions" />} columns={[
      { head: 'Transaction', cell: (e) => <Link className="num text-accent hover:underline" href={`/transactions/${e.transactionId}`}>{e.transaction.reference}</Link> }, { head: 'What happened', cell: (e) => e.detail }, { head: 'Since', cell: (e) => dateTime(e.createdAt) }]} /></Panel>
    <Panel flush title="Positions"><Table rows={d.positions} keyOf={(p) => `${p.accountId}${p.asset}`} empty={<Empty title="No positions yet" />} columns={[
      { head: 'Account', cell: (p) => p.account }, { head: 'Asset', cell: (p) => p.asset }, { head: 'Status', cell: (p) => <Status value={p.verified ? 'VERIFIED' : p.kind === 'WATCH_WALLET' ? 'UNPROVEN' : 'PENDING'} /> }, { head: 'Total', right: true, cell: (p) => quantity(p.total, p.asset) }, { head: 'USD value', right: true, cell: (p) => usd(p.usdValue) }, { head: 'Source', cell: (p) => <span className="text-muted">{p.source}, {ago(p.asOf)}</span> }]} /></Panel>
  </div>}</Load></>;
}
