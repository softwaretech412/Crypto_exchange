'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { AuthCard } from '@/components/auth-card';
import { Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function Recover() {
  const [token, setToken] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  // The token is in the fragment, which browsers never send to a server or write to its logs.
  useEffect(() => setToken(location.hash.slice(1)), []);
  if (done) return <AuthCard title="Password saved"><p>Your old authenticator no longer works and every device is signed out. Sign in to set up a new one.</p><Link href="/login" className="mt-4 inline-block text-accent underline">Sign in</Link></AuthCard>;
  if (token === '') return <AuthCard title="Recovery link incomplete"><p>Open the full link you were given, or ask for a new one.</p></AuthCard>;
  return <AuthCard title="Recover your account"><Form submit="Save password" onDone={() => setDone(true)} action={(v) => api('POST', '/auth/recover', { token, password: v.password })} fields={[{ name: 'password', label: 'Choose a new password', type: 'password', minLength: 14, hint: 'At least 14 characters.' }]} /></AuthCard>;
}
