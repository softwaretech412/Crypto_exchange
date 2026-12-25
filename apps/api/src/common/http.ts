import { ProviderError } from './errors.js';

export interface JsonResponse<T> { status: number; headers: Headers; body: T }

const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * JSON request that classifies failure by what we know about its effect.
 * There is no automatic retry: for a payment, only the caller can decide that is safe.
 */
export async function requestJson<T>(provider: string, url: string, init: RequestInit = {}, opts: { timeoutMs?: number; allow?: number[] } = {}): Promise<JsonResponse<T>> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    text = await res.text();
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    throw new ProviderError(provider, code && NEVER_CONNECTED.has(code) ? 'NOT_SENT' : 'UNKNOWN', code ?? (e as Error).name);
  }
  if (!res.ok && !opts.allow?.includes(res.status)) {
    const outcome = res.status === 429 ? 'NOT_SENT' : res.status >= 500 || res.status === 408 || res.status === 409 ? 'UNKNOWN' : 'REJECTED';
    throw new ProviderError(provider, outcome, `HTTP ${res.status}${describe(text)}`);
  }
  try {
    return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as T };
  } catch {
    throw new ProviderError(provider, 'UNKNOWN', 'response was not JSON');
  }
}

function describe(text: string): string {
  try {
    const b = JSON.parse(text) as { message?: unknown; errors?: { message?: unknown } };
    const m = b.message ?? b.errors?.message;
    return typeof m === 'string' ? ` (${m.slice(0, 200)})` : '';
  } catch {
    return '';
  }
}
