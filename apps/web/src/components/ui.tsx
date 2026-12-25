'use client';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Ban, Check, Clock, Info, X } from 'lucide-react';
import { type ComponentProps, type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { STATUS, type Tone } from '@/lib/format';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

export function Button({ variant = 'secondary', className, ...p }: ComponentProps<'button'> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }) {
  return <button type="button" {...p} className={cx('inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-md px-3.5 font-medium whitespace-nowrap transition-colors disabled:opacity-50',
    variant === 'primary' && 'bg-accent text-accent-ink hover:opacity-90', variant === 'secondary' && 'border border-line bg-surface hover:bg-raised', variant === 'danger' && 'border border-critical text-critical-ink hover:bg-critical/10', variant === 'ghost' && 'px-2 text-muted hover:bg-raised hover:text-ink', className)} />;
}

const ICON = { good: Check, warning: Clock, critical: Ban, info: Info, neutral: Info };
const DOT: Record<Tone, string> = { good: 'text-good', warning: 'text-warning', critical: 'text-critical', info: 'text-accent', neutral: 'text-muted' };
export function Status({ value }: { value: string }) {
  const [label, tone] = STATUS[value] ?? [value, 'neutral' as Tone];
  const Icon = ICON[tone];
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><Icon aria-hidden className={cx('size-3.5 shrink-0', DOT[tone])} strokeWidth={2.5} />{label}</span>;
}

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="mb-5 flex flex-wrap items-center justify-between gap-3"><h1 className="text-xl font-semibold">{title}</h1><div className="flex flex-wrap gap-2">{children}</div></div>;
}
export function Panel({ title, note, action, children, flush }: { title?: string; note?: ReactNode; action?: ReactNode; children: ReactNode; flush?: boolean }) {
  return <section className="min-w-0 rounded-lg border border-line bg-surface">
    {title && <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3"><div><h2 className="font-semibold">{title}</h2>{note && <p className="mt-0.5 text-xs text-muted">{note}</p>}</div>{action}</header>}
    <div className={flush ? '' : 'p-4'}>{children}</div>
  </section>;
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="px-4 py-8 text-center"><p className="font-medium">{title}</p>{children && <div className="mx-auto mt-1 max-w-md text-muted">{children}</div>}</div>;
}
export function Notice({ tone = 'info', children }: { tone?: Tone; children: ReactNode }) {
  const Icon = tone === 'info' ? Info : tone === 'good' ? Check : AlertTriangle;
  return <div role={tone === 'critical' ? 'alert' : 'status'} className="flex items-start gap-2.5 rounded-lg border border-line bg-surface px-4 py-3"><Icon aria-hidden className={cx('mt-0.5 size-4 shrink-0', DOT[tone])} /><div className="min-w-0 flex-1">{children}</div></div>;
}

interface Query<T> { data?: T; error: Error | null; isPending: boolean; refetch: () => unknown }
/** Loading, failure and data are always distinct. A failure is never drawn as an empty list. */
export function Load<T>({ q, children }: { q: Query<T>; children: (data: T) => ReactNode }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  if (q.error) return <Empty title="This could not be loaded">{q.error.message}<div className="mt-3"><Button onClick={() => void q.refetch()}>Try again</Button></div></Empty>;
  return <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading">{[70, 90, 55].map((w) => <div key={w} className="h-4 animate-pulse rounded bg-raised" style={{ width: `${w}%` }} />)}</div>;
}

export interface Column<T> { head: string; cell: (row: T) => ReactNode; right?: boolean }
export function Table<T>({ rows, columns, keyOf, empty }: { rows: T[]; columns: Column<T>[]; keyOf: (r: T) => string; empty: ReactNode }) {
  if (!rows.length) return <>{empty}</>;
  return <div className="overflow-x-auto"><table className="w-full border-collapse"><thead><tr className="border-b border-line text-left text-xs text-muted">{columns.map((c) => <th key={c.head} scope="col" className={cx('px-4 py-2 font-medium whitespace-nowrap', c.right && 'text-right')}>{c.head}</th>)}</tr></thead>
    <tbody>{rows.map((r) => <tr key={keyOf(r)} className="border-b border-line last:border-0 hover:bg-raised">{columns.map((c) => <td key={c.head} className={cx('px-4 py-2.5 align-top', c.right && 'num text-right whitespace-nowrap')}>{c.cell(r)}</td>)}</tr>)}</tbody></table></div>;
}

export interface Field { name: string; label: string; type?: 'text' | 'email' | 'password' | 'date' | 'number' | 'select' | 'textarea' | 'otp' | 'checkbox' | 'country'; options?: [string, string][]; hint?: string; optional?: boolean; initial?: string; placeholder?: string; minLength?: number; autoComplete?: string }
export type Values = Record<string, string>;
const input = 'w-full rounded-md border border-line bg-surface px-3 py-2 text-ink';

export function FieldInput({ f, value, onChange }: { f: Field; value: string; onChange: (v: string) => void }) {
  const id = useId();
  const common = { id, name: f.name, required: !f.optional && f.type !== 'checkbox', 'aria-describedby': f.hint ? `${id}-h` : undefined };
  const hint = f.hint && <p id={`${id}-h`} className="mt-1 text-xs text-muted">{f.hint}</p>;
  if (f.type === 'checkbox') return <div><label htmlFor={id} className="flex items-center gap-2"><input {...common} type="checkbox" checked={value === 'true'} onChange={(e) => onChange(String(e.target.checked))} className="size-4 accent-(--accent)" />{f.label}</label>{hint}</div>;
  return <div><label htmlFor={id} className="mb-1 block font-medium">{f.label}{f.optional && <span className="font-normal text-muted"> (optional)</span>}</label>
    {f.type === 'select' ? <select {...common} value={value} onChange={(e) => onChange(e.target.value)} className={input}><option value="" disabled>Choose…</option>{f.options!.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      : f.type === 'textarea' ? <textarea {...common} rows={3} minLength={f.minLength} value={value} onChange={(e) => onChange(e.target.value)} className={input} />
        : f.type === 'otp' ? <input {...common} inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} title="Six digits" value={value} onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))} className={cx(input, 'num max-w-36 tracking-[0.3em]')} />
          : f.type === 'country' ? <input {...common} maxLength={2} pattern="[A-Z]{2}" title="Two letters, e.g. DE" placeholder="DE" value={value} onChange={(e) => onChange(e.target.value.toUpperCase())} className={cx(input, 'max-w-20 uppercase')} />
            : <input {...common} type={f.type ?? 'text'} step={f.type === 'number' ? 'any' : undefined} minLength={f.minLength} placeholder={f.placeholder} autoComplete={f.autoComplete ?? (f.type === 'password' ? 'new-password' : undefined)} value={value} onChange={(e) => onChange(e.target.value)} className={input} />}
    {hint}</div>;
}

/** Shared form: the submit button names the action, errors stay beside it, and input survives a failure. */
export function Form({ fields, submit, action, onDone, danger, children, onCancel }: { fields: Field[] | ((v: Values) => Field[]); submit: string; action: (v: Values) => Promise<unknown>; onDone?: () => void; danger?: boolean; children?: ReactNode; onCancel?: () => void }) {
  const [values, setValues] = useState<Values>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const queries = useQueryClient();
  const initials = (list: Field[]) => Object.fromEntries(list.map((f) => [f.name, values[f.name] ?? f.initial ?? (f.type === 'checkbox' ? 'false' : '')]));
  const list = typeof fields === 'function' ? fields(initials(fields(values))) : fields;
  const current = initials(list);
  async function go(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await action(current);
      await queries.invalidateQueries();
      onDone?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
      if ('otp' in current) setValues((v) => ({ ...v, otp: '' }));
    } finally {
      setBusy(false);
    }
  }
  return <form onSubmit={(e) => void go(e)} className="space-y-4">{children}{list.map((f) => <FieldInput key={f.name} f={f} value={current[f.name]!} onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))} />)}
    {error && <p role="alert" className="text-critical-ink">{error}</p>}
    <div className="flex justify-end gap-2">{onCancel && <Button onClick={onCancel}>Cancel</Button>}<Button type="submit" variant={danger ? 'danger' : 'primary'} disabled={busy}>{busy ? 'Working…' : submit}</Button></div></form>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { ref.current?.showModal(); ref.current?.querySelector<HTMLElement>('form input, form select, form textarea, form [type=submit]')?.focus(); }, []);
  return <dialog ref={ref} aria-labelledby={id} onClose={onClose} className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-line bg-surface p-0 text-ink shadow-xl backdrop:bg-black/50">
    <header className="flex items-center justify-between border-b border-line px-5 py-3"><h2 id={id} className="text-base font-semibold">{title}</h2><Button variant="ghost" aria-label="Close" onClick={onClose}><X className="size-4" /></Button></header><div className="p-5">{children}</div></dialog>;
}
export function FormDialog({ label, title, variant, disabled, ...form }: { label: ReactNode; title: string; variant?: 'primary' | 'secondary' | 'danger'; disabled?: boolean } & Omit<Parameters<typeof Form>[0], 'onDone' | 'onCancel'>) {
  const [open, setOpen] = useState(false);
  return <><Button variant={variant} disabled={disabled} onClick={() => setOpen(true)}>{label}</Button>{open && <Dialog title={title} onClose={() => setOpen(false)}><Form {...form} danger={variant === 'danger'} onDone={() => setOpen(false)} onCancel={() => setOpen(false)} /></Dialog>}</>;
}
/** A one-time link that will not be shown again. */
export function SecretLink({ title, url, onClose, children }: { title: string; url: string; onClose: () => void; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return <Dialog title={title} onClose={onClose}><p>{children}</p><p className="num my-4 rounded-md border border-line bg-raised p-3 text-xs break-all">{url}</p><div className="flex justify-end"><Button variant="primary" onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy link'}</Button></div></Dialog>;
}
export const OTP: Field = { name: 'otp', label: 'Authenticator code', type: 'otp', hint: 'Each code works once.' };
export function Facts({ items }: { items: [string, ReactNode][] }) {
  return <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-5 gap-y-2">{items.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}</dl>;
}
