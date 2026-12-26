'use client';
import { QRCodeSVG } from 'qrcode.react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthCard } from '@/components/auth-card';
import { type Field, Form, Notice, OTP } from '@/components/ui';
import { api, ApiError, setToken } from '@/lib/api';
import { useSession } from '@/lib/session';

const SSO_FAILED: Record<string, string> = {
  FAILED: 'Your institution\'s sign-in could not be confirmed. Start again.',
  NO_ACCOUNT: 'Your institution confirmed who you are, but there is no active account here for that person.',
  SETUP_FIRST: 'Sign in once with your password and set up your authenticator. After that you can use your institution\'s sign-in.',
};
type Tokens = { accessToken: string; mfaEnrolled: boolean };
export default function Login() {
  const { me, reload, signOut } = useSession();
  const router = useRouter();
  const [needsCode, setNeedsCode] = useState(false);
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [sso, setSso] = useState(false);
  const [failed, setFailed] = useState('');
  useEffect(() => {
    const code = /^#sso=(\w+)$/.exec(location.hash)?.[1];
    if (!code) return;
    setFailed(SSO_FAILED[code] ?? SSO_FAILED.FAILED!);
    history.replaceState(null, '', location.pathname);
  }, []);
  useEffect(() => { if (me?.mfa) router.replace(me.organization ? '/overview' : '/compliance'); }, [me, router]);

  if (setup) return <AuthCard title="Set up your authenticator">
    <p className="mb-4 text-muted">Every account needs a second factor. Scan this with an authenticator app, then enter the code it shows.</p>
    <div className="mb-3 flex justify-center rounded-md bg-white p-4"><QRCodeSVG value={setup.uri} size={176} /></div>
    <p className="mb-4 text-xs text-muted">Or type this key: <span className="num break-all text-ink">{setup.secret}</span></p>
    <Form fields={[{ ...OTP, hint: undefined }]} submit="Turn on and continue" action={async (v) => { setToken((await api<Tokens>('POST', '/auth/mfa/enable', v)).accessToken); await reload(); }} />
  </AuthCard>;

  // Back from the institution's sign-in: the person is known, their authenticator is still to come.
  if (me && !me.mfa && me.mfaSetUp) return <AuthCard title="Enter your code"><p className="mb-4 text-muted">Signed in as {me.email}. Enter the code from your authenticator app to continue.</p>
    <Form fields={[{ ...OTP, hint: undefined }]} submit="Continue" action={async (v) => { setToken((await api<Tokens>('POST', '/auth/mfa/verify', v)).accessToken); await reload(); }} onCancel={() => void signOut()} /></AuthCard>;
  if (sso) return <AuthCard title="Sign in with your institution"><Form fields={[{ name: 'email', label: 'Work email', type: 'email', autoComplete: 'username' }]} submit="Continue" action={async (v) => location.assign((await api<{ url: string }>('POST', '/auth/sso/start', v)).url)} onCancel={() => setSso(false)} /></AuthCard>;

  const fields: Field[] = [{ name: 'email', label: 'Work email', type: 'email', autoComplete: 'username' }, { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' }, ...(needsCode ? [{ ...OTP, hint: undefined }] : [])];
  return <AuthCard title="Sign in">{failed && <div className="mb-4"><Notice tone="warning">{failed}</Notice></div>}<Form fields={fields} submit={needsCode ? 'Sign in' : 'Continue'} action={async ({ email, password, otp }) => {
    try {
      const t = await api<Tokens>('POST', '/auth/login', { email, password, ...(otp && { otp }) });
      setToken(t.accessToken);
      if (t.mfaEnrolled) await reload();
      else setSetup(await api('POST', '/auth/mfa/setup'));
    } catch (e) {
      if (e instanceof ApiError && e.code === 'MFA_REQUIRED') return setNeedsCode(true);
      throw e;
    }
  }} /><button type="button" className="mt-4 text-accent underline" onClick={() => { setFailed(''); setSso(true); }}>Sign in with your institution</button><p className="mt-5 border-t border-line pt-4 text-muted">Lost your password or authenticator? Ask platform support for a recovery link. They will check who you are first.</p><p className="mt-3 text-muted">New institution? <Link href="/register" className="text-accent underline">Register</Link></p></AuthCard>;
}
