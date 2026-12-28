'use client';
import { useState } from 'react';
import { api } from '@/lib/api';
import { amount, dateTime, KIND, label, quantity, ROLE, usd } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Check, Counterparty, Tx } from '@/lib/types';
import { Documents } from './documents';
import { cx, Empty, type Field, Facts, FormDialog, Load, Notice, OTP, PageHead, Panel, SecretLink, Status, Table } from './ui';

interface Org { id: string; legalName: string; registrationNumber: string; country: string; status: string; createdAt: string; owners: { id: string; fullName: string; nationality: string; ownershipPercent: string; isController: boolean; documentRef: string; screening: string; screeningDetail: { note?: string; matches?: { name: string; score: number }[] } | null }[] }
interface Funds { id: string; category: string; description: string; documentRef: string; createdAt: string; account: { label: string; kind: string }; organization: { legalName: string } }
type QueueTx = Tx & { riskScore: number | null; organization: { legalName: string }; counterparty: Counterparty | null; checks: Check[]; exceptions: { id: string; type: string; detail: string; status: string }[] };
interface Alert { id: string; rule: string; severity: string; detail: string; status: string; createdAt: string; transaction: { reference: string; organization: { legalName: string } } | null; deposit: { externalId: string; asset: string; amount: string; sender: string | null; account: { label: string }; organization: { legalName: string } } | null }
const NOTE: Field = { name: 'note', label: 'Rationale', type: 'textarea', minLength: 10, hint: 'Kept in the staff audit trail. The institution does not see it.' };

export function StaffConsole() {
  const { can } = useSession();
  const [tab, setTab] = useState('holds');
  const review = can('staff:compliance');
  const tabs = review ? [['holds', 'Holds'], ['alerts', 'Alerts'], ['institutions', 'Institutions'], ['funds', 'Source of funds'], ['exceptions', 'Needs review'], ['access', 'Access requests']] : [['institutions', 'Institutions'], ['access', 'Access requests']];
  const shown = tabs.some(([k]) => k === tab) ? tab : 'institutions';
  return <><PageHead title="Compliance" /><div role="tablist" className="mb-4 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line">{tabs.map(([k, l]) => <button key={k} role="tab" aria-selected={shown === k} onClick={() => setTab(k!)} className={cx('-mb-px border-b-2 px-3 py-2 whitespace-nowrap', shown === k ? 'border-accent font-medium' : 'border-transparent text-muted hover:text-ink')}>{l}</button>)}</div>
    {shown === 'holds' ? <Queue status="COMPLIANCE_HOLD" /> : shown === 'exceptions' ? <Queue status="NEEDS_REVIEW" /> : shown === 'alerts' ? <Alerts /> : shown === 'funds' ? <FundsQueue /> : shown === 'access' ? <AccessQueue /> : <Institutions />}</>;
}

function Queue({ status }: { status: 'COMPLIANCE_HOLD' | 'NEEDS_REVIEW' }) {
  const q = useApi<QueueTx[]>(`/staff/transactions?status=${status}`, 30_000);
  const hold = status === 'COMPLIANCE_HOLD';
  return <Load q={q}>{(rows) => (rows.length ? <div className="space-y-4">{rows.map((t) => <Panel key={t.id} title={`${t.reference} · ${t.organization.legalName}`} note={`${KIND[t.kind]}, started ${dateTime(t.createdAt)} by ${t.initiatedBy.fullName}`} action={hold ? <div className="flex gap-2">
      <FormDialog variant="danger" label="Block" title={`Block ${t.reference}`} submit="Block permanently" fields={[NOTE, OTP]} action={(v) => api('POST', `/staff/transactions/${t.id}/decision`, { ...v, decision: 'REJECT' })} />
      <FormDialog variant="primary" label="Release" title={`Release ${t.reference}`} submit="Release for approval" fields={[NOTE, OTP]} action={(v) => api('POST', `/staff/transactions/${t.id}/decision`, { ...v, decision: 'APPROVE' })}><p>It still needs approval inside the institution before anything is sent.</p></FormDialog></div>
      : t.exceptions.some((e) => e.type === 'RETURNED_AFTER_SETTLEMENT' && e.status === 'OPEN') ? <FormDialog variant="primary" label="Close as returned" title={`Close ${t.reference}`} submit="Check with the bank and close" fields={[NOTE, OTP]} action={(v) => api('POST', `/staff/transactions/${t.id}/returned`, v)}><p>The bank is asked first. If it confirms the money is back, the ledger entry is reversed and the amount is free to spend again. The payment is not sent again.</p></FormDialog>
      : !t.providerRef && <FormDialog label="Confirm it was never sent" title={`Close ${t.reference}`} submit="Mark as never executed" fields={[NOTE, OTP]} action={(v) => api('POST', `/staff/transactions/${t.id}/not-sent`, v)}><p>Check with the provider first. If the money did move, the institution could pay twice.</p></FormDialog>}>
    <div className="grid gap-5 lg:grid-cols-2"><Facts items={[['Amount', <span key="a" className="num">{quantity(t.amount, t.asset)} {t.asset} ({usd(t.usdValue)})</span>], ['To', `${t.destination.name}${t.destination.country ? ` (${t.destination.country})` : ''}`], ['Destination', <span key="d" className="num break-all">{t.destination.value}</span>], ['Purpose', t.purpose], ['Risk score', <span key="r" className="num">{t.riskScore ?? '—'} of 100</span>]]} />
      <ul className="space-y-2">{hold ? t.checks.filter((c) => c.outcome !== 'PASS').map((c) => <li key={c.id}><p className="flex items-center gap-2"><Status value={c.outcome} /><span className="font-medium">{label(c.check)}</span></p><p className="text-muted">{c.detail}</p>{c.evidence?.matches?.map((m, i) => <p key={i} className="text-xs text-muted">{m.name}, score {m.score.toFixed(2)}, {m.topics.join(', ')}</p>)}</li>) : t.exceptions.map((e) => <li key={e.id}><span className="font-medium">{label(e.type)}</span><p className="text-muted">{e.detail}</p></li>)}</ul></div></Panel>)}</div>
    : <Panel><Empty title={hold ? 'No transactions on hold' : 'No transactions need review'} /></Panel>)}</Load>;
}
interface Access { id: string; kind: 'INVITATION' | 'RECOVERY'; email: string; fullName: string; role: string; note: string | null; createdAt: string; expiresAt: string; requestedBy: { id: string; fullName: string }; organization: { legalName: string } | null }
interface Approved { status: string; emailed?: boolean; recoveryToken?: string; expiresAt?: string; fullName?: string }
function AccessQueue() {
  const { me, can } = useSession();
  const q = useApi<Access[]>('/staff/access-requests', 30_000);
  const [link, setLink] = useState<Approved | null>(null);
  const [told, setTold] = useState('');
  const decide = (r: Access, decision: 'APPROVE' | 'REJECT') => <FormDialog variant={decision === 'APPROVE' ? 'primary' : 'danger'} label={label(decision)} title={`${label(decision)}: ${r.fullName}`} submit={label(decision)} fields={[NOTE, OTP]} action={async (v) => {
    const a = await api<Approved>('POST', `/staff/access-requests/${r.id}/decision`, { ...v, decision });
    setTold(a.status !== 'APPROVED' || a.recoveryToken ? '' : a.emailed ? `Approved. A link was sent to ${r.email}.` : r.kind === 'INVITATION' ? `Approved. ${r.requestedBy.fullName} can now create the link under Settings.` : '');
    if (a.recoveryToken) setLink(a);
  }}>{decision === 'APPROVE' ? <p>{r.kind === 'RECOVERY' ? 'Whoever opens the link takes over this account. Satisfy yourself that the identity check was real.' : 'This institution has nobody else who can decide yet. Confirm with the institution, on a number you already have, that this person exists and has this role.'}</p> : undefined}</FormDialog>;
  return <div className="space-y-4">{told && <Notice tone="good">{told}</Notice>}
    <Panel flush title="Access requests" note="Recoveries, and the first members of an institution. The person who asked can never decide." action={can('staff:compliance') && <FormDialog label="Request recovery" title="Request account recovery" submit="Send to a colleague" fields={[{ name: 'email', label: 'Email of the locked-out person', type: 'email' }, { ...NOTE, label: 'How you checked their identity' }, OTP]} action={(v) => api('POST', '/staff/recovery', v)}><p>For someone who lost their password or authenticator. Call the person on a number you already have on file, not one from the request. A colleague must approve before a link exists.</p></FormDialog>}>
      <Load q={q}>{(rows) => <Table rows={rows} keyOf={(r) => r.id} empty={<Empty title="Nothing is waiting" />} columns={[
        { head: 'Request', cell: (r) => <><span className="font-medium">{r.kind === 'RECOVERY' ? 'Account recovery' : 'New member'}</span><p className="text-xs text-muted">until {dateTime(r.expiresAt)}</p></> }, { head: 'Person', cell: (r) => <>{r.fullName}, {ROLE[r.role]}<p className="text-muted">{r.email}</p></> }, { head: 'Institution', cell: (r) => r.organization?.legalName ?? 'Platform' },
        { head: 'Asked by', cell: (r) => <>{r.requestedBy.fullName}{r.note && <p className="max-w-md text-muted">{r.note}</p>}</> },
        { head: '', cell: (r) => (r.requestedBy.id === me!.id ? <span className="whitespace-nowrap text-muted">Waiting for a colleague</span> : r.email === me!.email ? <span className="text-muted">Your own account</span> : <div className="flex justify-end gap-2">{decide(r, 'REJECT')}{decide(r, 'APPROVE')}</div>) }]} />}</Load></Panel>
    {link && <SecretLink title="Recovery link created" url={`${location.origin}/recover#${link.recoveryToken}`} onClose={() => setLink(null)}>It could not be emailed, so give it to {link.fullName} directly over a secure channel. It is shown once and works until {dateTime(link.expiresAt!)}.</SecretLink>}</div>;
}
function Alerts() {
  const q = useApi<Alert[]>('/staff/alerts', 30_000);
  const decide = (a: Alert, status: string, text: string) => <FormDialog label={text} title={`${text}: ${label(a.rule)}`} submit={text} fields={[NOTE]} action={(v) => api('POST', `/staff/alerts/${a.id}/decision`, { ...v, status })}>{status === 'ESCALATED' ? <p>Escalating records that a report may be needed. It does not file one.</p> : undefined}</FormDialog>;
  return <Panel flush title="Monitoring alerts" note="Do not tell the institution that an alert exists."><Load q={q}>{(rows) => <Table rows={rows} keyOf={(a) => a.id} empty={<Empty title="No alerts" />} columns={[
    { head: 'Rule', cell: (a) => <><span className="font-medium">{label(a.rule)}</span><p className="text-muted">{a.detail}</p></> }, { head: 'Severity', cell: (a) => label(a.severity) }, { head: 'Institution', cell: (a) => <>{(a.transaction ?? a.deposit)?.organization.legalName}<p className="num text-xs text-muted">{a.transaction?.reference}{a.deposit && <>Deposit of {amount(a.deposit.amount)} {a.deposit.asset} to {a.deposit.account.label}{a.deposit.sender && `, from ${a.deposit.sender}`}</>}</p></> }, { head: 'Status', cell: (a) => <Status value={a.status} /> },
    { head: '', cell: (a) => a.status !== 'CLEARED' && <div className="flex justify-end gap-2">{a.status === 'OPEN' && decide(a, 'ESCALATED', 'Escalate')}{decide(a, 'CLEARED', 'Clear')}</div> }]} />}</Load></Panel>;
}
function Institutions() {
  const { can } = useSession();
  const q = useApi<Org[]>('/staff/organizations');
  const decide = (o: Org, decision: string, text: string, variant?: 'primary' | 'danger') => <FormDialog variant={variant} label={text} title={`${text} ${o.legalName}`} submit={text} fields={[NOTE, { name: 'messageToInstitution', label: 'Message to the institution', type: 'textarea', optional: true }, OTP]} action={(v) => api('POST', `/staff/organizations/${o.id}/decision`, { ...v, decision })} />;
  return <Load q={q}>{(rows) => (rows.length ? <div className="space-y-4">{rows.map((o) => <Panel key={o.id} flush title={o.legalName} note={`${o.country} · ${o.registrationNumber} · registered ${dateTime(o.createdAt)}`} action={<div className="flex items-center gap-3"><Status value={o.status} />{can('staff:compliance') && <>{['PENDING_REVIEW', 'SUSPENDED'].includes(o.status) && <>{decide(o, 'REJECTED', 'Reject', 'danger')}{decide(o, 'APPROVED', 'Approve', 'primary')}</>}{o.status === 'APPROVED' && decide(o, 'SUSPENDED', 'Suspend', 'danger')}</>}</div>}>
    <Table rows={o.owners} keyOf={(w) => w.id} empty={<Empty title="No owners declared" />} columns={[{ head: 'Owner', cell: (w) => <>{w.fullName}{w.isController && <span className="text-muted">, controller</span>}</> }, { head: 'Nationality', cell: (w) => w.nationality }, { head: 'Share', right: true, cell: (w) => `${amount(w.ownershipPercent)}%` }, { head: 'Document', cell: (w) => (can('staff:compliance') ? <Documents staff subject="OWNER" id={w.id} reference={w.documentRef} /> : w.documentRef) }, { head: 'Screening', cell: (w) => <><Status value={w.screening} /><p className="text-xs text-muted">{w.screeningDetail?.note ?? w.screeningDetail?.matches?.map((m) => `${m.name} ${m.score.toFixed(2)}`).join('; ')}</p></> }]} /></Panel>)}</div> : <Panel><Empty title="No institutions registered" /></Panel>)}</Load>;
}
function FundsQueue() {
  const q = useApi<Funds[]>('/staff/funds');
  return <Panel flush title="Source of funds to review" note="Approval lasts one year."><Load q={q}>{(rows) => <Table rows={rows} keyOf={(f) => f.id} empty={<Empty title="Nothing to review" />} columns={[
    { head: 'Institution', cell: (f) => <>{f.organization.legalName}<p className="text-muted">{f.account.label}</p></> }, { head: 'Declared source', cell: (f) => <><span className="font-medium">{label(f.category)}</span><p className="max-w-lg text-muted">{f.description}</p></> }, { head: 'Document', cell: (f) => <Documents staff subject="FUNDS" id={f.id} reference={f.documentRef} /> },
    { head: '', cell: (f) => <div className="flex justify-end gap-2">{(['REJECT', 'APPROVE'] as const).map((d) => <FormDialog key={d} variant={d === 'APPROVE' ? 'primary' : 'danger'} label={label(d)} title={`${label(d)} source of funds`} submit={label(d)} fields={[NOTE, OTP]} action={(v) => api('POST', `/staff/funds/${f.id}/decision`, { ...v, decision: d })} />)}</div> }]} />}</Load></Panel>;
}
