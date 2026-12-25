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
    <body><Providers wsOrigin={process.env.PUBLIC_WS_ORIGIN ?? 'http://localhost:4000'}>{children}</Providers></body></html>;
}
