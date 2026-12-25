'use client';
import { NewTransaction, TxTable } from '@/components/transactions';
import { Empty, Load, PageHead, Panel, Status, Table } from '@/components/ui';
import { ago, quantity, usd } from '@/lib/format';
import { useApi } from '@/lib/session';
import type { Treasury, Tx } from '@/lib/types';

export default function DigitalAssets() {
  const t = useApi<Treasury>('/treasury/overview');
  const conversions = useApi<{ items: Tx[] }>('/transactions?kind=CONVERSION&limit=20');
  const withdrawals = useApi<{ items: Tx[] }>('/transactions?kind=CRYPTO_WITHDRAWAL&limit=20');
  return <><PageHead title="Digital Assets"><NewTransaction kind="CONVERSION" /><NewTransaction kind="CRYPTO_WITHDRAWAL" /></PageHead>
    <div className="space-y-4">
      <Panel flush title="Holdings by wallet" note="Valued at reference rates, not at a price you could trade at."><Load q={t}>{(d) => <Table rows={d.positions.filter((p) => p.network)} keyOf={(p) => `${p.accountId}${p.asset}`} empty={<Empty title="No digital assets yet">Add a wallet to see its balances.</Empty>} columns={[
        { head: 'Asset', cell: (p) => <span className="font-medium">{p.asset}</span> }, { head: 'Network', cell: (p) => <span className="capitalize">{p.network}</span> }, { head: 'Wallet', cell: (p) => p.account }, { head: 'Ownership', cell: (p) => <Status value={p.verified ? 'VERIFIED' : 'UNPROVEN'} /> },
        { head: 'Balance', right: true, cell: (p) => quantity(p.total, p.asset) }, { head: 'USD value', right: true, cell: (p) => usd(p.usdValue) }, { head: 'Updated', cell: (p) => <span className="whitespace-nowrap text-muted">{ago(p.asOf)}</span> }]} />}</Load></Panel>
      <Panel flush title="Conversions"><Load q={conversions}>{(d) => <TxTable rows={d.items} empty="No conversions yet" />}</Load></Panel>
      <Panel flush title="Withdrawals"><Load q={withdrawals}>{(d) => <TxTable rows={d.items} empty="No withdrawals yet" />}</Load></Panel>
    </div></>;
}
