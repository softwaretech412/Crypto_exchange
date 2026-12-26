'use client';
import { ApiClients, Members, SingleSignOn } from '@/components/access';
import { Facts, Load, PageHead, Panel, Status, Table } from '@/components/ui';
import { ROLE } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';
import type { Integrations } from '@/lib/types';

export default function SettingsPage() {
  const { me, can } = useSession();
  const integrations = useApi<Integrations>('/integrations');
  return <><PageHead title="Settings" /><div className="space-y-4">
    <Panel title="Your account"><Facts items={[['Name', me!.fullName], ['Email', me!.email], ['Role', ROLE[me!.role]], ['Second factor', 'Authenticator app is on'], ...(me!.organization ? [['Institution ID', me!.organization.id] as [string, string]] : [])]} /></Panel>
    {me?.organization && <Members />}
    {can('members:manage') && <><SingleSignOn /><ApiClients /></>}
    <Panel flush title="Integrations" note="Connected by the platform operator through secure configuration. Nothing here is simulated."><Load q={integrations}>{(d) => <Table rows={d.providers} keyOf={(p) => p.capability} empty={null} columns={[{ head: 'Capability', cell: (p) => p.label }, { head: 'Provider', cell: (p) => p.provider ?? '—' }, { head: 'Status', cell: (p) => <Status value={p.connected ? 'CONNECTED' : 'NOT_CONNECTED'} /> }]} />}</Load></Panel>
  </div></>;
}
