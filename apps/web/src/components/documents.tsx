'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api, ApiError, download } from '@/lib/api';
import { useApi } from '@/lib/session';
import { Button } from './ui';

interface Doc { id: string; subject: string; subjectId: string; name: string; size: number }
const MAX = 8 * 1024 * 1024;

/** Files that prove one owner or one source-of-funds declaration. */
export function Documents({ subject, id, reference, staff, canAdd }: { subject: 'OWNER' | 'FUNDS'; id: string; reference: string; staff?: boolean; canAdd?: boolean }) {
  const base = staff ? '/staff/documents' : '/documents';
  const q = useApi<Doc[]>(staff || canAdd !== undefined ? base : null);
  const queries = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (what: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try { await what(); } catch (e) { setError(e instanceof ApiError ? e.message : 'Something went wrong. Try again.'); } finally { setBusy(false); }
  };
  const add = (file: File) => run(async () => {
    if (file.size > MAX) throw new ApiError(413, 'FILE_TOO_LARGE', 'Files can be at most 8 MB');
    await api('POST', `/documents/${subject}/${id}`, file, { 'X-File-Name': encodeURIComponent(file.name) });
    await queries.invalidateQueries();
  });
  const files = q.data?.filter((d) => d.subject === subject && d.subjectId === id);
  return <div className="space-y-1"><p>{reference}</p>
    {files?.map((d) => <button key={d.id} type="button" disabled={busy} onClick={() => void run(() => download(`${base}/${d.id}`, d.name))} className="block max-w-64 truncate text-left underline underline-offset-2" title={`Download ${d.name}`}>{d.name}</button>)}
    {files?.length === 0 && <p className="text-xs text-muted">No file attached</p>}
    {q.error && <p className="text-xs text-critical-ink">Files could not be loaded</p>}
    {canAdd && <><input ref={picker} type="file" accept=".pdf,.png,.jpg,.jpeg" className="hidden" aria-label="File to attach" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void add(f); }} /><Button disabled={busy} onClick={() => picker.current?.click()}>{busy ? 'Working…' : 'Attach file'}</Button></>}
    {error && <p role="alert" className="text-xs text-critical-ink">{error}</p>}</div>;
}
