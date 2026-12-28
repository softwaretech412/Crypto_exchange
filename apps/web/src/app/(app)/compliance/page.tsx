'use client';
import { Counterparties } from '@/components/counterparties';
import { Documents } from '@/components/documents';
import { StaffConsole } from '@/components/staff';
import { Empty, Facts, FormDialog, Load, Notice, PageHead, Panel, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { amount, dateTime } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Account } from '@/lib/types';

interface Org { legalName: string; registrationNumber: string; country: string; status: string; statusReason: string | null; owners: { id: string; fullName: string; nationality: string; ownershipPercent: string; isController: boolean; documentRef: string }[] }
interface Funds { id: string; category: string; documentRef: string; status: string; validUntil: string | null; account: { label: string } }
const CATEGORY: [string, string][] = [['OPERATING_REVENUE', 'Operating revenue'], ['CAPITAL_CONTRIBUTION', 'Capital contribution'], ['INVESTMENT_PROCEEDS', 'Investment proceeds'], ['LOAN', 'Loan'], ['ASSET_SALE', 'Sale of assets'], ['OTHER', 'Other']];

export default function Compliance() { return useSession().me?.organization ? <Institution /> : <StaffConsole />; }

function Institution() {
  const { can, reload } = useSession();
  const org = useApi<Org>('/organizations/me');
  const funds = useApi<Funds[]>('/compliance/funds');
  const accounts = useApi<Account[]>('/accounts').data ?? [];
  const manage = can('kyb:manage');
  return <><PageHead title="Compliance" /><div className="space-y-4">
    <Load q={org}>{(o) => {
      const editable = manage && ['DRAFT', 'REJECTED'].includes(o.status);
      return <><Panel title="Business verification" action={<Status value={o.status} />}><Facts items={[['Legal name', o.legalName], ['Registration', o.registrationNumber], ['Country', o.country]]} />{o.statusReason && <div className="mt-4"><Notice tone="warning">{o.statusReason}</Notice></div>}
        {editable && <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"><p className="text-muted">Declare everyone who owns 25% or more, and at least one person who controls the business.</p><FormDialog variant="primary" label="Submit for verification" title="Submit for verification?" submit="Submit" disabled={!o.owners.some((x) => x.isController)} fields={[]} action={async () => { await api('POST', '/organizations/me/submit'); await reload(); }}><p>Ownership details are locked while the review is open.</p></FormDialog></div>}</Panel>
        <Panel flush title="Beneficial owners" action={editable && <FormDialog label="Add owner" title="Add beneficial owner" submit="Add owner" action={(v) => api('POST', '/organizations/me/owners', { ...v, ownershipPercent: Number(v.ownershipPercent), isController: v.isController === 'true' })} fields={[{ name: 'fullName', label: 'Full legal name' }, { name: 'birthDate', label: 'Date of birth', type: 'date' }, { name: 'nationality', label: 'Nationality', type: 'country' }, { name: 'ownershipPercent', label: 'Ownership, %', type: 'number' }, { name: 'isController', label: 'Controls the business (director or similar)', type: 'checkbox' }, { name: 'documentRef', label: 'Identity document reference', hint: 'Where the document is stored. Do not enter the document number.' }]} />}>
          <Table rows={o.owners} keyOf={(w) => w.id} empty={<Empty title="No owners declared yet" />} columns={[{ head: 'Name', cell: (w) => w.fullName }, { head: 'Nationality', cell: (w) => w.nationality }, { head: 'Share', right: true, cell: (w) => `${amount(w.ownershipPercent)}%` }, { head: 'Controller', cell: (w) => (w.isController ? 'Yes' : 'No') }, { head: 'Document', cell: (w) => <Documents subject="OWNER" id={w.id} reference={w.documentRef} canAdd={manage || undefined} /> }, { head: '', cell: (w) => editable && <Remove id={w.id} name={w.fullName} /> }]} /></Panel></>;
    }}</Load>
    <Panel flush title="Source of funds" note="Each account needs an approved declaration before it can send money." action={manage && <FormDialog label="Declare source" title="Declare source of funds" disabled={!accounts.length} submit="Send for review" action={(v) => api('POST', '/compliance/funds', v)} fields={[{ name: 'accountId', label: 'Account', type: 'select', options: accounts.map((a) => [a.id, a.label]) }, { name: 'category', label: 'Main source', type: 'select', options: CATEGORY }, { name: 'description', label: 'Explain where the money comes from', type: 'textarea', minLength: 20 }, { name: 'documentRef', label: 'Supporting document reference' }]} />}>
      <Load q={funds}>{(d) => <Table rows={d} keyOf={(f) => f.id} empty={<Empty title="No declarations yet">{!accounts.length && 'Add an account first.'}</Empty>} columns={[{ head: 'Account', cell: (f) => f.account.label }, { head: 'Source', cell: (f) => CATEGORY.find(([k]) => k === f.category)?.[1] }, { head: 'Document', cell: (f) => <Documents subject="FUNDS" id={f.id} reference={f.documentRef} canAdd={manage ? f.status === 'PENDING' : undefined} /> }, { head: 'Status', cell: (f) => <Status value={f.status} /> }, { head: 'Valid until', cell: (f) => (f.validUntil ? dateTime(f.validUntil) : '—') }]} />}</Load></Panel>
    <Counterparties />
  </div></>;
}
const Remove = ({ id, name }: { id: string; name: string }) => <FormDialog label="Remove" title={`Remove ${name}?`} variant="danger" submit="Remove owner" fields={[]} action={() => api('DELETE', `/organizations/me/owners/${id}`)} />;
