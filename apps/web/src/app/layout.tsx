import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { Providers } from '@/lib/session';
import './globals.css';

export const metadata: Metadata = { title: { default: 'Treasury', template: '%s · Treasury' }, robots: { index: false } };
const THEME = `try{var t=localStorage.getItem('theme');document.documentElement.dataset.theme=t||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light')}catch(e){}`;

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return <html lang="en" suppressHydrationWarning><head><script nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME }} /></head>
    <body><Providers wsOrigin={process.env.PUBLIC_WS_ORIGIN ?? 'http://localhost:4000'}>{children}</Providers>
      {process.env.DEMO === '1' && <p role="note" className="sticky bottom-0 z-50 bg-[#f2a600] px-4 py-1.5 text-center text-xs font-medium text-black">Demo: the company, bank, custodian and blockchain are all invented. No real money moves. Do not send funds to any address shown.</p>}
    </body></html>;
}
