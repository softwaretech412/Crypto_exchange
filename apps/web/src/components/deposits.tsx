'use client';
import { dateTime, quantity, short, usd } from '@/lib/format';
import { useApi } from '@/lib/session';
import type { Deposit } from '@/lib/types';
import { Empty, Load, Panel, Table } from './ui';

const NOTE = {
  BANK: 'Posted by the bank since the account was connected. The latest 100 are shown; older ones are in Reports.',
  CHAIN: 'Final transfers since the wallet was added, read from the blockchain. ETH, POL and BNB arrive in the balance only and are not listed.',
};
export function Deposits({ from }: { from: 'BANK' | 'CHAIN' }) {
  const q = useApi<Deposit[]>(`/deposits?from=${from}`, 60_000);
  return <Panel flush title="Incoming" note={NOTE[from]}><Load q={q}>{(rows) => <Table rows={rows} keyOf={(d) => d.id} empty={<Empty title="Nothing has arrived yet" />} columns={[
    { head: 'Arrived', cell: (d) => <span className="whitespace-nowrap">{dateTime(d.occurredAt)}</span> }, { head: 'Account', cell: (d) => d.account.label },
    { head: 'From', cell: (d) => <>{d.isReturn && <p className="font-medium">Your own payment, returned</p>}{d.ownWallet && <p className="font-medium">Your own wallet: {d.ownWallet}</p>}{d.sender ? <span className="num" title={d.sender}>{short(d.sender)}</span> : <span className="text-muted">{d.description ?? (d.isReturn ? '' : 'Not stated')}</span>}</> },
    { head: 'Amount', right: true, cell: (d) => `${quantity(d.amount, d.asset)} ${d.asset}` }, { head: 'USD value', right: true, cell: (d) => usd(d.usdValue) }]} />}</Load></Panel>;
}
