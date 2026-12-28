'use client';
import { useState } from 'react';
import { Button, Empty, FieldInput, Load, Notice, PageHead, Panel, Table } from '@/components/ui';
import { api, ApiError, download } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { useApi, useSession } from '@/lib/session';

interface Row { sequence: string; actor: string; action: string; entityType: string; entityId: string; createdAt: string; hash: string }
const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);

export default function Reports() {
  const { can, me } = useSession();
  const [from, setFrom] = useState(day(30));
  const [to, setTo] = useState(day(0));
  const [error, setError] = useState('');
  const [check, setCheck] = useState<{ valid: boolean; entries: number; brokenAt: string | null } | null>(null);
  const audit = useApi<Row[]>(can('audit:read') ? '/audit' : null);
  const reports = me?.organization ? (can('reports:read') ? [['transactions', 'Transactions', 'Every transaction with approvers, provider references and settlement times.', '/reports/transactions.csv'], ['ledger', 'Ledger', 'Double-entry lines posted at settlement.', '/reports/ledger.csv'], ['deposits', 'Incoming deposits', 'Money that arrived at your banks and wallets.', '/reports/deposits.csv']] : [])
    : can('staff:compliance') ? [['threshold', 'Threshold and alerts', 'Data to support regulatory filings across all institutions. Nothing is filed from here.', '/staff/reports/threshold.csv'], ['large_deposits', 'Large deposits and alerts', 'Arrivals at or above the reporting threshold or with an alert, across all institutions.', '/staff/reports/deposits.csv']] : [];
  const get = (path: string, name: string) => { setError(''); download(`${path}?from=${from}&to=${to}`, `${name}_${from}_${to}.csv`).catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'The download failed')); };
  return <><PageHead title="Reports" /><div className="space-y-4">
    {reports.length > 0 && <Panel title="Exports"><div className="mb-4 flex flex-wrap gap-4"><FieldInput f={{ name: 'from', label: 'First day (UTC)', type: 'date' }} value={from} onChange={setFrom} /><FieldInput f={{ name: 'to', label: 'Last day (UTC)', type: 'date' }} value={to} onChange={setTo} /></div>{error && <p role="alert" className="mb-3 text-critical-ink">{error}</p>}
      <ul className="divide-y divide-line border-t border-line">{reports.map(([k, l, d, p]) => <li key={k} className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="font-medium">{l}</p><p className="text-muted">{d}</p></div><Button disabled={!from || !to} onClick={() => get(p!, k!)}>Download CSV</Button></li>)}</ul></Panel>}
    {can('audit:read') && <Panel flush title="Audit log" note="Each entry is chained to the one before it, so a change or gap is detectable." action={<Button onClick={() => void api<NonNullable<typeof check>>('GET', '/audit/verify').then(setCheck, () => setError('Verification could not run'))}>Verify chain</Button>}>
      {check && <div className="p-4"><Notice tone={check.valid ? 'good' : 'critical'}>{check.valid ? `All ${check.entries} entries on the platform are intact.` : `The chain is broken at entry ${check.brokenAt}. Preserve the database and start an incident.`}</Notice></div>}
      <Load q={audit}>{(d) => <Table rows={d} keyOf={(r) => r.sequence} empty={<Empty title="No entries yet" />} columns={[{ head: 'Entry', cell: (r) => <span className="num">{r.sequence}</span> }, { head: 'Time', cell: (r) => <span className="whitespace-nowrap">{dateTime(r.createdAt)}</span> }, { head: 'Who', cell: (r) => r.actor }, { head: 'Action', cell: (r) => <span className="num">{r.action}</span> }, { head: 'Record', cell: (r) => <span className="num text-xs text-muted">{r.entityType} {r.entityId.slice(-8)}</span> }, { head: 'Hash', cell: (r) => <span className="num text-xs text-muted" title={r.hash}>{r.hash.slice(0, 12)}</span> }]} />}</Load></Panel>}
    {!reports.length && !can('audit:read') && <Panel><Empty title="Your role has no reports" /></Panel>}
  </div></>;
}
