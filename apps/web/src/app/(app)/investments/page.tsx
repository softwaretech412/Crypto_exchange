'use client';
import { AccountList, NotConnected } from '@/components/accounts';
import { NewTransaction, TxTable } from '@/components/transactions';
import { Empty, FormDialog, Load, Notice, PageHead, Panel } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import type { Account, Integrations, Tx } from '@/lib/types';

export default function Investments() {
  const { can } = useSession();
  const accounts = useApi<Account[]>('/accounts?kind=INVESTMENT');
  const redemptions = useApi<{ items: Tx[] }>('/transactions?kind=INVESTMENT_REDEMPTION&limit=20');
  const on = useApi<Integrations>('/integrations').data?.providers.find((p) => p.capability === 'investment');
  return <><PageHead title="Investment Assets">{can('accounts:manage') && <FormDialog label="Connect custodian account" title="Connect custodian account" disabled={!on?.connected} submit="Verify and connect" action={(v) => api('POST', '/accounts/investment', v)} fields={[{ name: 'label', label: 'Name for this account' }, { name: 'externalId', label: 'Account ID at the custodian' }]} />}<NewTransaction kind="INVESTMENT_REDEMPTION" /></PageHead>
    <div className="space-y-4">
      <Notice>Holdings appear only when the custodian of record confirms them. Depository printouts, screenshots and server records are not accepted as assets, and are never treated as cash.</Notice>
      <Panel flush title="Custodied holdings"><Load q={accounts}>{(d) => <AccountList accounts={d} empty={on?.connected ? <Empty title="No custodian accounts yet" /> : <NotConnected what="investment custodian">Each custodian needs its own contract and integration. The platform operator sets this up.</NotConnected>} />}</Load></Panel>
      <Panel flush title="Redemption requests"><Load q={redemptions}>{(d) => <TxTable rows={d.items} empty="No redemption requests" />}</Load></Panel>
    </div></>;
}
