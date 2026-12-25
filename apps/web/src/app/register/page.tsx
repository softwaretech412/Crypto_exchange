'use client';
import Link from 'next/link';
import { useState } from 'react';
import { AuthCard } from '@/components/auth-card';
import { Form } from '@/components/ui';
import { api } from '@/lib/api';

export default function Register() {
  const [done, setDone] = useState(false);
  if (done) return <AuthCard title="Institution registered"><p>Sign in to set up your authenticator and submit your business for verification.</p><Link href="/login" className="mt-4 inline-block text-accent underline">Sign in</Link></AuthCard>;
  return <AuthCard title="Register an institution"><Form submit="Register" onDone={() => setDone(true)} action={(v) => api('POST', '/organizations/register', v)} fields={[
    { name: 'legalName', label: 'Legal name' }, { name: 'registrationNumber', label: 'Company registration number' }, { name: 'country', label: 'Country of registration', type: 'country' },
    { name: 'adminName', label: 'Your full name' }, { name: 'adminEmail', label: 'Work email', type: 'email' }, { name: 'password', label: 'Password', type: 'password', minLength: 14, hint: 'At least 14 characters.' }]} />
    <p className="mt-5 border-t border-line pt-4 text-muted">Already registered? <Link href="/login" className="text-accent underline">Sign in</Link></p></AuthCard>;
}
