'use client';
import { RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/lib/api';
import { ago, quantity, short } from '@/lib/format';
import { useSession } from '@/lib/session';
import type { Account } from '@/lib/types';
import { Button, Empty, FormDialog, Status } from './ui';

export function AccountList({ accounts, empty }: { accounts: Account[]; empty: ReactNode }) {
  if (!accounts.length) return <>{empty}</>;
  return <ul className="divide-y divide-line">{accounts.map((a) => <AccountRow key={a.id} a={a} />)}</ul>;
}
function AccountRow({ a }: { a: Account }) {
  const { can } = useSession();
  const queries = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const refresh = async () => {
    setBusy(true);
    setError('');
    await api('POST', `/accounts/${a.id}/refresh`).catch((e: unknown) => setError(e instanceof ApiError ? e.message : 'Refresh failed'));
    await queries.invalidateQueries();
    setBusy(false);
  };
  const watch = a.kind === 'WATCH_WALLET';
  return <li className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-4 py-3">
    <div className="min-w-56 flex-1"><p className="font-medium">{a.label}</p><p className="num mt-0.5 text-xs text-muted" title={a.address ?? a.externalId}>{a.network && `${a.network} · `}{short(a.address ?? a.externalId)}</p><div className="mt-1.5 text-xs"><Status value={watch && a.verification !== 'VERIFIED' ? 'UNPROVEN' : a.verification} />{watch && <span className="ml-3 text-muted">Watch only</span>}</div></div>
    <div className="min-w-48 text-right">{a.balances.length ? a.balances.map((b) => <p key={b.asset} className="num">{quantity(b.total, b.asset)} <span className="text-muted">{b.asset}</span></p>) : <p className="text-muted">No balance reported yet</p>}
      {a.balances[0] && <p className="mt-1 text-xs text-muted">{a.balances[0].source === 'chain' ? 'Read from the blockchain' : `Reported by ${a.balances[0].source}`} {ago(a.balances[0].asOf)}</p>}{error && <p role="alert" className="mt-1 text-xs text-critical-ink">{error}</p>}</div>
    <div className="flex gap-1"><Button variant="ghost" aria-label={`Refresh ${a.label}`} disabled={busy} onClick={() => void refresh()}><RefreshCw className={`size-4 ${busy ? 'animate-spin' : ''}`} /></Button>
      {a.ownershipMessage && can('accounts:manage') && <FormDialog label="Prove ownership" title={`Prove you control ${a.label}`} submit="Verify signature" action={(v) => api('POST', `/accounts/${a.id}/ownership`, v)} fields={[{ name: 'signature', label: 'Signature', type: 'textarea', placeholder: '0x…' }]}><div><p className="mb-2">Sign this exact message with the wallet, then paste the signature. Signing costs nothing and moves nothing.</p><pre className="num rounded-md border border-line bg-raised p-3 text-xs break-all whitespace-pre-wrap">{a.ownershipMessage}</pre></div></FormDialog>}</div>
  </li>;
}
export const NotConnected = ({ what, children }: { what: string; children: ReactNode }) => <Empty title={`No ${what} is connected`}>{children}</Empty>;
