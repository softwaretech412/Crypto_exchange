import { type NextRequest, NextResponse } from 'next/server';

/** Forwards /api to the API so cookies stay same-origin, and sets a per-request content security policy. */
export function proxy(req: NextRequest) {
  const { pathname, search } = req.nextUrl;
  if (pathname.startsWith('/api/')) return NextResponse.rewrite(new URL(pathname + search, process.env.API_ORIGIN ?? 'http://localhost:4000'));

  const nonce = btoa(crypto.randomUUID());
  const ws = new URL(process.env.PUBLIC_WS_ORIGIN ?? 'http://localhost:4000');
  const dev = process.env.NODE_ENV === 'development';
  const csp = [
    "default-src 'self'", `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'",
    `connect-src 'self' ${ws.origin} ${ws.origin.replace('http', 'ws')}`, "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
  const headers = new Headers(req.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('Referrer-Policy', 'no-referrer');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return res;
}
export const config = { matcher: ['/((?!_next/static|_next/image|icon.svg).*)'] };
