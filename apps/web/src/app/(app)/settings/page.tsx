'use client';
import { useState } from 'react';
import { Facts, FormDialog, Load, PageHead, Panel, SecretLink, Status, Table } from '@/components/ui';
import { api } from '@/lib/api';
import { dateTime, ROLE } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Integrations } from '@/lib/types';

interface Member { id: string; email: string; fullName: string; role: string; status: string; mfaEnabledAt: string | null }
const ROLES: [string, string][] = [['TREASURER', 'Treasurer: starts transactions'], ['APPROVER', 'Approver: approves transactions and counterparties'], ['ORG_COMPLIANCE', 'Compliance: manages verification'], ['AUDITOR', 'Auditor: reads everything'], ['ORG_ADMIN', 'Administrator: manages members and accounts']];

export default function SettingsPage() {
  const { me, can } = useSession();
  const [invite, setInvite] = useState<{ link: string; expiresAt: string } | null>(null);
  const members = useApi<Member[]>(me?.organization ? '/organizations/me/members' : null);
  const integrations = useApi<Integrations>('/integrations');
  return <><PageHead title="Settings" /><div className="space-y-4">
    <Panel title="Your account"><Facts items={[['Name', me!.fullName], ['Email', me!.email], ['Role', ROLE[me!.role]], ['Second factor', 'Authenticator app is on'], ...(me!.organization ? [['Institution ID', me!.organization.id] as [string, string]] : [])]} /></Panel>
    {me?.organization && <Panel flush title="Members" note="The person who starts a transaction can never approve it, so you need at least a treasurer and an approver." action={can('members:manage') && <FormDialog label="Invite member" title="Invite member" submit="Create invitation" fields={[{ name: 'fullName', label: 'Full name' }, { name: 'email', label: 'Work email', type: 'email' }, { name: 'role', label: 'Role', type: 'select', options: ROLES }]} action={async (v) => { const r = await api<{ inviteToken: string; expiresAt: string }>('POST', '/organizations/me/members', v); setInvite({ link: `${location.origin}/invite#${r.inviteToken}`, expiresAt: r.expiresAt }); }} />}>
      <Load q={members}>{(d) => <Table rows={d} keyOf={(m) => m.id} empty={null} columns={[{ head: 'Name', cell: (m) => <>{m.fullName}<p className="text-muted">{m.email}</p></> }, { head: 'Role', cell: (m) => ROLE[m.role] }, { head: 'Status', cell: (m) => <Status value={m.status} /> }, { head: 'Second factor', cell: (m) => (m.mfaEnabledAt ? 'On' : 'Not set up') }, { head: '', cell: (m) => can('members:manage') && m.id !== me.id && m.status !== 'DISABLED' && <div className="text-right"><FormDialog variant="danger" label="Disable" title={`Disable ${m.fullName}?`} submit="Disable member" fields={[]} action={() => api('DELETE', `/organizations/me/members/${m.id}`)}><p>They are signed out at once and cannot sign in again.</p></FormDialog></div> }]} />}</Load></Panel>}
    <Panel flush title="Integrations" note="Connected by the platform operator through secure configuration. Nothing here is simulated."><Load q={integrations}>{(d) => <Table rows={d.providers} keyOf={(p) => p.capability} empty={null} columns={[{ head: 'Capability', cell: (p) => p.label }, { head: 'Provider', cell: (p) => p.provider ?? '—' }, { head: 'Status', cell: (p) => <Status value={p.connected ? 'CONNECTED' : 'NOT_CONNECTED'} /> }]} />}</Load></Panel>
    {invite && <SecretLink title="Invitation created" url={invite.link} onClose={() => setInvite(null)}>Send this link over a secure channel. It is shown once and works until {dateTime(invite.expiresAt)}.</SecretLink>}
  </div></>;
}
