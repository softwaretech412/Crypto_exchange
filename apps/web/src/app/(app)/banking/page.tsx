'use client';
import { AccountList, NotConnected } from '@/components/accounts';
import { Counterparties } from '@/components/counterparties';
import { Deposits } from '@/components/deposits';
import { NewTransaction, TxTable } from '@/components/transactions';
import { Empty, FormDialog, Load, PageHead, Panel } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi, useSession } from '@/lib/session';
import type { Account, Integrations, Tx } from '@/lib/types';

export default function Banking() {
  const { can } = useSession();
  const accounts = useApi<Account[]>('/accounts?kind=BANK');
  const payments = useApi<{ items: Tx[] }>('/transactions?kind=FIAT_PAYMENT&limit=20');
  const on = useApi<Integrations>('/integrations').data?.providers.find((p) => p.capability === 'banking');
  return <><PageHead title="Banking">{can('accounts:manage') && <FormDialog label="Connect bank account" title="Connect bank account" disabled={!on?.connected} submit="Verify and connect" action={(v) => api('POST', '/accounts/bank', v)} fields={[{ name: 'label', label: 'Name for this account' }, { name: 'externalId', label: 'Account ID at the banking provider', hint: 'The provider must list the account as belonging to your institution.' }]} />}<NewTransaction kind="FIAT_PAYMENT" /></PageHead>
    <div className="space-y-4">
      <Panel flush title="Bank accounts" note="Balances come from the bank through the provider. They cannot be entered here."><Load q={accounts}>{(d) => <AccountList accounts={d} empty={on?.connected ? <Empty title="No bank accounts yet" /> : <NotConnected what="banking provider">The platform operator must connect a banking provider before accounts, payments or SWIFT wires are available.</NotConnected>} />}</Load></Panel>
      <Panel flush title="Payments"><Load q={payments}>{(d) => <TxTable rows={d.items} empty="No payments yet" />}</Load></Panel>
      <Deposits from="BANK" />
      <Counterparties kind="BANK" />
    </div></>;
}
