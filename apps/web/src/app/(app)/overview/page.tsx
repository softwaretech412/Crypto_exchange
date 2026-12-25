'use client';
import Link from 'next/link';
import { ActivityChart, Allocation } from '@/components/charts';
import { TxTable } from '@/components/transactions';
import { Empty, Load, Notice, PageHead, Panel, Status } from '@/components/ui';
import { usd } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Integrations, Network, Treasury, Tx } from '@/lib/types';

export default function Overview() {
  const { me } = useSession();
  const t = useApi<Treasury>('/treasury/overview', 60_000);
  const recent = useApi<{ items: Tx[] }>('/transactions?limit=8');
  const integrations = useApi<Integrations>('/integrations');
  const networks = useApi<Network[]>('/integrations/networks', 60_000);
  const org = me!.organization!;
  return <><PageHead title="Overview" />
    {org.status !== 'APPROVED' && <div className="mb-4"><Notice tone="warning">{org.status === 'PENDING_REVIEW' ? 'Your business verification is under review. Money movement opens once it is approved.' : org.status === 'SUSPENDED' ? <>Your institution is suspended, so money cannot move. <Link href="/compliance" className="text-accent underline">See why</Link></> : <>Business verification is not complete, so money cannot move yet. <Link href="/compliance" className="text-accent underline">Go to Compliance</Link></>}</Notice></div>}
    <div className="grid gap-4 *:min-w-0 xl:grid-cols-3">
      <div className="xl:col-span-2"><Panel><Load q={t}>{(d) => <div className="flex flex-wrap items-end justify-between gap-6"><div><p className="text-muted">Verified portfolio</p><p className="mt-1 text-4xl font-semibold">{usd(d.totals.portfolioUsd)}</p>{d.totals.portfolioUsd === null && <p className="mt-1 text-muted">No verified account has reported a balance yet.</p>}{d.totals.unpriced.length > 0 && <p className="mt-1 text-muted">Excludes {d.totals.unpriced.join(', ')}: no reference rate.</p>}</div>
        <dl className="flex flex-wrap gap-x-8 gap-y-3">{([['Fiat', d.totals.fiatUsd], ['Digital assets', d.totals.digitalUsd], ['Investments', d.totals.investmentUsd]] as const).map(([k, v]) => <div key={k}><dt className="text-xs text-muted">{k}</dt><dd className="num mt-0.5 text-base">{usd(v)}</dd></div>)}</dl></div>}</Load></Panel></div>
      <Panel title="Needs attention"><Load q={t}>{(d) => {
        const items = [['PENDING_APPROVAL', d.statuses.PENDING_APPROVAL], ['COMPLIANCE_HOLD', d.statuses.COMPLIANCE_HOLD], ['NEEDS_REVIEW', d.statuses.NEEDS_REVIEW], ['SUBMITTED', d.statuses.SUBMITTED]].filter((x): x is [string, number] => !!x[1]);
        return items.length ? <ul className="space-y-2">{items.map(([s, n]) => <li key={s}><Link href={`/transactions?status=${s}`} className="flex justify-between hover:underline"><Status value={s} /><span className="num">{n}</span></Link></li>)}</ul> : <p className="text-muted">Nothing is waiting.</p>;
      }}</Load></Panel>
      <div className="xl:col-span-2"><Panel title="Settled value, last 30 days"><Load q={t}>{(d) => (d.activity.length ? <ActivityChart activity={d.activity} /> : <Empty title="Nothing settled in the last 30 days">Transactions appear here only once their settlement is confirmed.</Empty>)}</Load></Panel></div>
      <Panel title="Holdings by asset"><Load q={t}>{(d) => (d.byAsset.length ? <Allocation rows={d.byAsset} /> : <p className="text-muted">Verified balances appear here.</p>)}</Load></Panel>
      <div className="xl:col-span-2"><Panel flush title="Recent transactions" action={<Link href="/transactions" className="text-accent hover:underline">All transactions</Link>}><Load q={recent}>{(d) => <TxTable compact rows={d.items} />}</Load></Panel></div>
      <Panel title="Connections"><div className="space-y-4"><Load q={integrations}>{(d) => <ul className="space-y-2">{d.providers.map((p) => <li key={p.capability} className="flex justify-between gap-3"><span>{p.label}</span><Status value={p.connected ? 'CONNECTED' : 'NOT_CONNECTED'} /></li>)}</ul>}</Load><hr className="border-line" /><Load q={networks}>{(d) => <ul className="space-y-2">{d.map((n) => <li key={n.id} className="flex justify-between gap-3"><span>{n.name} <span className="text-muted">{n.label}</span></span><Status value={n.state} /></li>)}</ul>}</Load></div></Panel>
    </div></>;
}
