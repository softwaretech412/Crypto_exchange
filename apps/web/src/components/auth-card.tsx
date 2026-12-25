import type { ReactNode } from 'react';
import { ThemeButton } from './shell';
export function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return <main className="grid min-h-dvh place-items-center p-4"><div className="w-full max-w-md"><div className="mb-4 flex items-center justify-between"><span className="text-base font-semibold">Treasury</span><ThemeButton /></div><div className="rounded-lg border border-line bg-surface p-6"><h1 className="mb-4 text-lg font-semibold">{title}</h1>{children}</div></div></main>;
}
