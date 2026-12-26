'use client';
import { AccountList } from '@/components/accounts';
import { Counterparties } from '@/components/counterparties';
import { Deposits } from '@/components/deposits';
import { NewTransaction } from '@/components/transactions';
import { Empty, type Field, FormDialog, Load, PageHead, Panel, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { amount } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Account, Integrations, Network } from '@/lib/types';

export default function Wallets() {
  const { can } = useSession();
  const custody = useApi<Account[]>('/accounts?kind=CUSTODY_WALLET');
  const watch = useApi<Account[]>('/accounts?kind=WATCH_WALLET');
  const networks = useApi<Network[]>('/integrations/networks', 60_000);
  const on = useApi<Integrations>('/integrations').data?.providers.find((p) => p.capability === 'custody')?.connected;
  const base: Field[] = [{ name: 'label', label: 'Name for this wallet' }, { name: 'network', label: 'Network', type: 'select', options: (networks.data ?? []).map((n) => [n.id, `${n.name} ${n.label}`]) }];
  return <><PageHead title="Wallets">{can('accounts:manage') && <>
      <FormDialog label="Watch an address" title="Watch an address" submit="Start watching" action={(v) => api('POST', '/accounts/watch', v)} fields={[...base, { name: 'address', label: 'Address', hint: 'Balances are read from the blockchain. A watched address cannot be spent from here.' }]} />
      <FormDialog label="Connect vault" title="Connect an existing vault" disabled={!on} submit="Verify and connect" action={(v) => api('POST', '/accounts/custody', v)} fields={[...base, { name: 'externalId', label: 'Vault account ID' }]} />
      <FormDialog label="Create wallet" title="Create a custody wallet" disabled={!on} submit="Create wallet" action={(v) => api('POST', '/accounts/custody/create', v)} fields={base} /></>}<NewTransaction kind="CRYPTO_WITHDRAWAL" /></PageHead>
    <div className="space-y-4">
      <Panel flush title="Custody wallets" note="Keys stay with the custodian. This platform never holds them."><Load q={custody}>{(d) => <AccountList accounts={d} empty={<Empty title={on ? 'No custody wallets yet' : 'No custodian is connected'}>{!on && 'The platform operator must connect a digital asset custodian before wallets can be created or spent from.'}</Empty>} />}</Load></Panel>
      <Panel flush title="Watched addresses" note="Counted in your portfolio only after you prove ownership."><Load q={watch}>{(d) => <AccountList accounts={d} empty={<Empty title="No watched addresses">Add an address to follow its balance.</Empty>} />}</Load></Panel>
      <Panel flush title="Networks"><Load q={networks}>{(d) => <Table rows={d} keyOf={(n) => n.id} empty={null} columns={[
        { head: 'Network', cell: (n) => <>{n.name} <span className="text-muted">{n.label}</span></> }, { head: 'Node', cell: (n) => <span title={n.error}><Status value={n.state} /></span> }, { head: 'Height', right: true, cell: (n) => amount(n.height) },
        { head: 'Typical fee', right: true, cell: (n) => (n.feeEstimate ? <span title={n.feeEstimate.basis}>{amount(n.feeEstimate.amount)} {n.feeEstimate.asset}</span> : '—') }, { head: 'Confirmations needed', right: true, cell: (n) => n.confirmations }, { head: 'Assets', cell: (n) => n.assets.join(', ') }]} />}</Load></Panel>
      <Deposits from="CHAIN" />
      <Counterparties kind="CRYPTO" />
    </div></>;
}
