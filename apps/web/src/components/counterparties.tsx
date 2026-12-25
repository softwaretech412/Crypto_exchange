'use client';
import { api } from '@/lib/api';
import { short } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Counterparty, Network } from '@/lib/types';
import { Empty, FormDialog, Load, OTP, Panel, Status, Table } from './ui';

export function Counterparties({ kind }: { kind?: 'BANK' | 'CRYPTO' }) {
  const { can, me } = useSession();
  const q = useApi<Counterparty[]>('/counterparties');
  const networks = useApi<Network[]>('/integrations/networks').data ?? [];
  return <Panel flush title="Counterparties" note="Each one is reviewed by a second person before it can be paid." action={can('counterparties:create') && <FormDialog label="Add counterparty" title="Add counterparty" submit="Send for review" action={(v) => api('POST', '/counterparties', { kind, ...v })} fields={(v) => {
    const k = kind ?? v.kind;
    return [
      ...(kind ? [] : [{ name: 'kind', label: 'Receives', type: 'select' as const, options: [['BANK', 'Bank payments'], ['CRYPTO', 'Digital assets']] as [string, string][] }]),
      { name: 'partyType', label: 'This is a', type: 'select', options: [['COMPANY', 'Company'], ['PERSON', 'Person']] }, { name: 'name', label: 'Full legal name', hint: 'Used for sanctions screening, so do not abbreviate.' }, { name: 'country', label: 'Country', type: 'country' },
      ...(k === 'BANK' ? [{ name: 'externalAccountId', label: 'Payee ID at the banking provider', hint: 'Bank details are kept at the provider, not here.' }, { name: 'currency', label: 'Currency', type: 'select' as const, options: [['USD', 'USD'], ['EUR', 'EUR']] as [string, string][] }] : []),
      ...(k === 'CRYPTO' ? [{ name: 'network', label: 'Network', type: 'select' as const, options: networks.map((n): [string, string] => [n.id, `${n.name} ${n.label}`]) }, { name: 'address', label: 'Address' }] : []),
    ];
  }} />}>
    <Load q={q}>{(all) => <Table rows={kind ? all.filter((c) => c.kind === kind) : all} keyOf={(c) => c.id} empty={<Empty title="No counterparties yet" />} columns={[
      { head: 'Name', cell: (c) => c.name }, { head: 'Country', cell: (c) => c.country }, { head: 'Destination', cell: (c) => <span className="num" title={c.address ?? c.externalAccountId ?? ''}>{c.network ?? c.currency} · {short(c.address ?? c.externalAccountId ?? '')}</span> }, { head: 'Status', cell: (c) => <Status value={c.status} /> },
      { head: '', cell: (c) => c.status === 'PENDING' && can('counterparties:approve') && c.createdById !== me?.id && <div className="flex justify-end gap-2">
        <FormDialog label="Approve" variant="primary" title={`Approve ${c.name}`} submit="Approve counterparty" fields={[OTP]} action={(v) => api('POST', `/counterparties/${c.id}/review`, { ...v, approve: true })}><p>Confirm the full destination with the recipient over a separate channel:<br /><span className="num break-all">{c.address ?? c.externalAccountId}</span></p></FormDialog>
        <FormDialog label="Reject" title={`Reject ${c.name}`} submit="Reject counterparty" fields={[OTP]} action={(v) => api('POST', `/counterparties/${c.id}/review`, { ...v, approve: false })} /></div> },
    ]} />}</Load></Panel>;
}
