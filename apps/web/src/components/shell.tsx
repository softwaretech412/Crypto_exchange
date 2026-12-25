'use client';
import { ArrowLeftRight, Building2, ChartNoAxesCombined, Coins, FileText, LayoutDashboard, LogOut, Menu, Moon, Settings, ShieldCheck, Sun, Vault, Wallet } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, useEffect, useState } from 'react';
import { dateTime, ROLE } from '@/lib/format';
import { useSession } from '@/lib/session';
import { Button, cx, Empty, Notice } from './ui';

const NAV = [
  ['/overview', 'Overview', LayoutDashboard], ['/banking', 'Banking', Building2], ['/investments', 'Investment Assets', ChartNoAxesCombined], ['/digital-assets', 'Digital Assets', Coins], ['/wallets', 'Wallets', Wallet],
  ['/transactions', 'Transactions', ArrowLeftRight], ['/treasury', 'Treasury', Vault], ['/compliance', 'Compliance', ShieldCheck], ['/reports', 'Reports', FileText], ['/settings', 'Settings', Settings],
] as const;
const STAFF = ['/compliance', '/reports', '/settings'];

export function ThemeButton() {
  const flip = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('theme', next);
  };
  return <Button variant="ghost" aria-label="Switch between light and dark theme" onClick={flip}><Moon className="size-4 dark:hidden" /><Sun className="hidden size-4 dark:block" /></Button>;
}

export function Shell({ children }: { children: ReactNode }) {
  const { me, loading, live, signOut } = useSession();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [path]);
  if (loading || !me?.mfa) return <div className="grid min-h-dvh place-items-center text-muted" role="status">Loading…</div>;
  const staff = !me.organization;
  const nav = staff ? NAV.filter(([href]) => STAFF.includes(href)) : NAV;
  const others = me.recoveries.filter((r) => r.id !== me.id);
  const sandbox = me.environment === 'sandbox';
  return <div className="min-h-dvh lg:grid lg:grid-cols-[14.5rem_1fr]">
    <aside className={cx('border-r border-line bg-surface lg:sticky lg:top-0 lg:block lg:h-dvh', open ? 'fixed inset-0 z-40 overflow-y-auto' : 'hidden')}>
      <div className="flex h-14 items-center justify-between border-b border-line px-4"><span className="text-base font-semibold">Treasury</span><Button variant="ghost" className="lg:hidden" onClick={() => setOpen(false)}>Close</Button></div>
      <nav aria-label="Main" className="p-2">{nav.map(([href, label, Icon]) => {
        const active = path === href || path.startsWith(`${href}/`);
        return <Link key={href} href={href} aria-current={active ? 'page' : undefined} className={cx('mb-0.5 flex items-center gap-3 rounded-md px-3 py-2', active ? 'bg-accent-wash font-medium text-ink' : 'text-muted hover:bg-raised hover:text-ink')}><Icon aria-hidden className={cx('size-4', active && 'text-accent')} />{label}</Link>;
      })}</nav>
    </aside>
    <div className="min-w-0">
      <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-surface px-4 lg:px-6">
        <Button variant="ghost" className="lg:hidden" aria-label="Open menu" onClick={() => setOpen(true)}><Menu className="size-5" /></Button>
        <div className="min-w-0 flex-1"><p className="truncate font-medium">{me.organization?.legalName ?? 'Platform operations'}</p></div>
        <span className={cx('rounded border px-2 py-0.5 text-xs font-medium', sandbox ? 'border-warning' : 'border-line')} title={sandbox ? 'Test networks and test provider accounts. No real money moves.' : 'Real money moves here.'}>{sandbox ? 'Sandbox' : 'Production'}</span>
        <span className="hidden items-center gap-1.5 text-xs text-muted sm:flex"><span className={cx('size-2 rounded-full', live ? 'bg-good' : 'bg-warning')} />{live ? 'Live' : 'Reconnecting'}</span>
        <ThemeButton />
        <div className="hidden text-right leading-tight md:block"><p>{me.fullName}</p><p className="text-xs text-muted">{ROLE[me.role]}</p></div>
        <Button variant="ghost" aria-label="Sign out" onClick={() => void signOut()}><LogOut className="size-4" /></Button>
      </header>
      <main className="mx-auto max-w-7xl p-4 lg:p-6">
        {me.heldUntil && <div className="mb-4"><Notice tone="warning">Your account was just recovered. You can view everything, but not make changes until {dateTime(me.heldUntil)}.</Notice></div>}
        {others.length > 0 && <div className="mb-4"><Notice tone="warning">Account recovery: {others.map((r) => `${r.fullName} (${ROLE[r.role]})`).join(', ')}. If your institution did not ask for this, an administrator should disable the member in Settings now.</Notice></div>}
        {staff && !nav.some(([h]) => path.startsWith(h)) ? <Empty title="This page is for institutions">Platform staff work from <Link href="/compliance" className="text-accent underline">Compliance</Link>.</Empty> : children}</main>
    </div>
  </div>;
}
