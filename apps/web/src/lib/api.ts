export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export interface Me {
  id: string; email: string; fullName: string; role: string; mfa: boolean; mfaSetUp: boolean; permissions: string[]; environment: 'sandbox' | 'production';
  heldUntil: string | null; recoveries: { id: string; fullName: string; role: string }[];
  organization: { id: string; legalName: string; status: string } | null;
}
interface Tokens { accessToken: string; mfaEnrolled: boolean }

/** Held in memory only, so a script injected into storage or a stolen disk image finds nothing. */
let token: string | null = null;
export const setToken = (t: string | null) => { token = t; };
export const getToken = () => token;

async function send(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const file = body instanceof Blob;
  try {
    return await fetch(`/api/v1${path}`, { method, headers: { ...(body !== undefined && { 'Content-Type': file ? 'application/octet-stream' : 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...headers }, body: body === undefined ? undefined : file ? body : JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'The server cannot be reached. Check your connection and try again.');
  }
}
async function fail(res: Response): Promise<never> {
  const b = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
  throw new ApiError(res.status, b?.error?.code ?? 'ERROR', b?.error?.message ?? `The server answered with an error (${res.status})`);
}

/** One refresh at a time across tabs: refresh tokens work once. */
export function refresh(): Promise<Tokens> {
  return navigator.locks.request('treasury-refresh', async () => {
    let res = await send('POST', '/auth/refresh');
    if (res.status === 409) { await new Promise((r) => setTimeout(r, 400)); res = await send('POST', '/auth/refresh'); }
    if (!res.ok) { token = null; return fail(res); }
    const t = (await res.json()) as Tokens;
    token = t.accessToken;
    return t;
  });
}
async function request(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
  let res = await send(method, path, body, headers);
  if (res.status === 401 && token && !path.startsWith('/auth/login')) { await refresh(); res = await send(method, path, body, headers); }
  return res.ok ? res : fail(res);
}
export async function api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const text = await (await request(method, path, body, headers)).text();
  return (text ? JSON.parse(text) : undefined) as T;
}
export async function download(path: string, filename: string) {
  const url = URL.createObjectURL(await (await request('GET', path)).blob());
  Object.assign(document.createElement('a'), { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
