'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { TxTable } from '@/components/transactions';
import { Button, Load, PageHead, Panel } from '@/components/ui';
import { api } from '@/lib/api';
import { KIND, STATUS } from '@/lib/format';
import { useApi } from '@/lib/session';
import type { Tx } from '@/lib/types';

const FILTER = ['PENDING_APPROVAL', 'COMPLIANCE_HOLD', 'AUTHORIZED', 'SUBMITTED', 'NEEDS_REVIEW', 'SETTLED', 'RECONCILED', 'RETURNED', 'BLOCKED', 'FAILED', 'REJECTED', 'CANCELLED'];
interface Page { items: Tx[]; nextCursor: string | null }
const select = 'h-9 rounded-md border border-line bg-surface px-3';

function List() {
  const params = useSearchParams();
  const router = useRouter();
  const [status, kind] = [params.get('status') ?? '', params.get('kind') ?? ''];
  const query = new URLSearchParams({ limit: '50', ...(status && { status }), ...(kind && { kind }) }).toString();
  const first = useApi<Page>(`/transactions?${query}`);
  const [more, setMore] = useState<{ query: string; pages: Page[] }>({ query: '', pages: [] });
  const extra = more.query === query ? more.pages : [];
  const set = (k: string, v: string) => { const p = new URLSearchParams(params); if (v) p.set(k, v); else p.delete(k); router.replace(`/transactions?${p}`); };
  return <Panel flush title="All transactions" action={<div className="flex flex-wrap gap-2">
      <select aria-label="Filter by status" className={select} value={status} onChange={(e) => set('status', e.target.value)}><option value="">Any status</option>{FILTER.map((s) => <option key={s} value={s}>{STATUS[s]![0]}</option>)}</select>
      <select aria-label="Filter by type" className={select} value={kind} onChange={(e) => set('kind', e.target.value)}><option value="">Any type</option>{Object.entries(KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>}>
    <Load q={first}>{(d) => {
      const cursor = (extra.at(-1) ?? d).nextCursor;
      return <><TxTable rows={[...d.items, ...extra.flatMap((p) => p.items)]} empty={status || kind ? 'No transactions match these filters' : 'No transactions yet'} />{cursor && <div className="border-t border-line p-3 text-center"><Button onClick={() => void api<Page>('GET', `/transactions?${query}&cursor=${cursor}`).then((p) => setMore({ query, pages: [...extra, p] }))}>Load more</Button></div>}</>;
    }}</Load></Panel>;
}
export default function Transactions() { return <><PageHead title="Transactions" /><Suspense><List /></Suspense></>; }
