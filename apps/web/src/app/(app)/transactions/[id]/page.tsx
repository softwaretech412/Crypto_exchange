'use client';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { Facts, FormDialog, Load, Notice, OTP, PageHead, Panel, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime, KIND, label, quantity, STATUS, usd } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { TxDetail } from '@/lib/types';

const mono = (s: string) => <span className="num break-all">{s}</span>;

export default function Detail() {
  const { id } = useParams<{ id: string }>();
  const { me, can } = useSession();
  const q = useApi<TxDetail>(`/transactions/${id}`, 15_000);
  return <Load q={q}>{(t) => {
    const mine = t.initiatedBy.id === me?.id;
    const waiting = t.status === 'PENDING_APPROVAL';
    const given = t.approvals.filter((a) => a.approved).length;
    const decided = t.approvals.some((a) => a.userId === me?.id);
    return <><Link href="/transactions" className="mb-2 inline-block text-accent hover:underline">All transactions</Link>
      <PageHead title={t.reference}>
        {waiting && can('transactions:approve') && !mine && !decided && <>
          <FormDialog variant="danger" label="Reject" title="Reject this transaction" submit="Reject transaction" fields={[{ name: 'note', label: 'Reason', type: 'textarea', minLength: 5 }]} action={(v) => api('POST', `/transactions/${id}/reject`, v)} />
          <FormDialog variant="primary" label="Approve" title="Approve this transaction" submit={`Approve ${quantity(t.amount, t.asset)} ${t.asset}`} fields={[{ name: 'note', label: 'Note', type: 'textarea', optional: true }, OTP]} action={(v) => api('POST', `/transactions/${id}/approve`, v)}><Facts items={[['Amount', mono(`${quantity(t.amount, t.asset)} ${t.asset}`)], ['To', t.destination.name], ['Destination', mono(t.destination.value)], ['Purpose', t.purpose]]} /></FormDialog></>}
        {waiting && mine && <FormDialog variant="danger" label="Cancel transaction" title="Cancel this transaction?" submit="Cancel transaction" fields={[]} action={() => api('POST', `/transactions/${id}/cancel`)}><p>It has not been sent. You can start a new one at any time.</p></FormDialog>}
      </PageHead>
      {t.statusReason && <div className="mb-4"><Notice tone={STATUS[t.status]?.[1] === 'critical' ? 'critical' : 'warning'}>{t.statusReason}</Notice></div>}
      <div className="grid gap-4 *:min-w-0 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Panel><div className="mb-4 flex flex-wrap items-end justify-between gap-4"><div><p className="text-muted">{KIND[t.kind]}</p><p className="num mt-1 text-3xl font-medium">{quantity(t.amount, t.asset)} <span className="text-muted">{t.asset}</span></p><p className="mt-1 text-muted"><span className="num">{usd(t.usdValue)}</span> at the reference rate when checked</p></div><p className="text-base"><Status value={t.status} /></p></div>
            <Facts items={[['From', t.sourceAccount.label], ['To', `${t.destination.name}${t.destination.country ? ` (${t.destination.country})` : ''}`], ['Destination', mono(t.destination.value)], ['Purpose', t.purpose], ['Started by', `${t.initiatedBy.fullName}, ${dateTime(t.createdAt)}`],
              ['Approvals', `${given} of ${t.requiredApprovals}${t.approvals.length ? `: ${t.approvals.map((a) => `${a.user.fullName}${a.approved ? '' : ' (rejected)'}`).join(', ')}` : ''}`], ['Provider reference', t.providerRef ? mono(t.providerRef) : 'Not submitted yet'], ...(t.chainTxHash ? [['Chain transaction', mono(t.chainTxHash)] as [string, React.ReactNode]] : [])]} /></Panel>
          <Panel title="Settlement evidence">{t.settlementEvidence ? <pre className="num overflow-x-auto text-xs whitespace-pre-wrap">{JSON.stringify(t.settlementEvidence, null, 2)}</pre> : <p className="text-muted">None yet. This transaction is not treated as settled until the provider{t.kind === 'CRYPTO_WITHDRAWAL' ? ' and an independent blockchain node both confirm' : ' confirms'} it.</p>}</Panel>
          {t.returnEvidence != null && <Panel title="Return evidence"><pre className="num overflow-x-auto text-xs whitespace-pre-wrap">{JSON.stringify(t.returnEvidence, null, 2)}</pre></Panel>}
          {t.journals.map((j) => <Panel key={j.id} flush title={j.kind === 'RETURN' ? 'Ledger entry: return' : 'Ledger entry: settlement'}><Table rows={j.lines} keyOf={(l) => l.id} empty={null} columns={[{ head: 'Account', cell: (l) => mono(l.account) }, { head: 'Debit', right: true, cell: (l) => (l.amount.startsWith('-') ? '' : `${quantity(l.amount, l.asset)} ${l.asset}`) }, { head: 'Credit', right: true, cell: (l) => (l.amount.startsWith('-') ? `${quantity(l.amount.slice(1), l.asset)} ${l.asset}` : '') }]} /></Panel>)}
          {t.checks.length > 0 && <Panel flush title="Account and funding checks"><Table rows={t.checks} keyOf={(c) => c.id} empty={null} columns={[{ head: 'Check', cell: (c) => label(c.check) }, { head: 'Result', cell: (c) => <Status value={c.outcome} /> }, { head: 'Detail', cell: (c) => c.detail }]} /></Panel>}
        </div>
        <Panel title="History"><ol>{t.events.map((e, i) => <li key={e.id} className="relative pb-5 pl-6 last:pb-0">{i < t.events.length - 1 && <span aria-hidden className="absolute top-3 bottom-0 left-[5px] w-px bg-line" />}<span aria-hidden className="absolute top-1.5 left-0 size-[11px] rounded-full border-2 border-accent bg-surface" /><p className="font-medium">{STATUS[e.toStatus]?.[0]}</p>{e.note && <p className="text-muted">{e.note}</p>}<p className="text-xs text-muted">{dateTime(e.createdAt)}</p></li>)}</ol></Panel>
      </div></>;
  }}</Load>;
}
