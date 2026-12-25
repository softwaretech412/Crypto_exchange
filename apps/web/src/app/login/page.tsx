'use client';
import { QRCodeSVG } from 'qrcode.react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthCard } from '@/components/auth-card';
import { type Field, Form, OTP } from '@/components/ui';
import { api, ApiError, setToken } from '@/lib/api';
import { useSession } from '@/lib/session';

type Tokens = { accessToken: string; mfaEnrolled: boolean };
export default function Login() {
  const { me, reload } = useSession();
  const router = useRouter();
  const [needsCode, setNeedsCode] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  useEffect(() => { if (me?.mfa) router.replace(me.organization ? '/overview' : '/compliance'); }, [me, router]);

  if (setup) return <AuthCard title="Set up your authenticator">
    <p className="mb-4 text-muted">Every account needs a second factor. Scan this with an authenticator app, then enter the code it shows.</p>
    <div className="mb-3 flex justify-center rounded-md bg-white p-4"><QRCodeSVG value={setup.uri} size={176} /></div>
    <p className="mb-4 text-xs text-muted">Or type this key: <span className="num break-all text-ink">{setup.secret}</span></p>
    <Form fields={[{ ...OTP, hint: undefined }]} submit="Turn on and continue" action={async (v) => { setToken((await api<Tokens>('POST', '/auth/mfa/enable', v)).accessToken); await reload(); }} />
  </AuthCard>;

  const fields: Field[] = [{ name: 'email', label: 'Work email', type: 'email', autoComplete: 'username' }, { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' }, ...(needsCode ? [{ ...OTP, hint: undefined }] : [])];
  return <AuthCard title="Sign in"><Form fields={fields} submit={needsCode ? 'Sign in' : 'Continue'} action={async ({ email, password, otp }) => {
    try {
      const t = await api<Tokens>('POST', '/auth/login', { email, password, ...(otp && { otp }) });
      setToken(t.accessToken);
      if (t.mfaEnrolled) await reload();
      else setSetup(await api('POST', '/auth/mfa/setup'));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'MFA_REQUIRED') return setNeedsCode(true);
      throw e;
    }
  }} /><p className="mt-5 border-t border-line pt-4 text-muted">Lost your password or authenticator? Ask platform support for a recovery link. They will check who you are first.</p><p className="mt-3 text-muted">New institution? <Link href="/register" className="text-accent underline">Register</Link></p></AuthCard>;
}
