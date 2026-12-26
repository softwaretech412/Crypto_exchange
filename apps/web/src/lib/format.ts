/** Formats decimal strings without passing through a float, so no digit is ever altered. */
export function amount(v: string | null | undefined, decimals?: number): string {
  if (v === null || v === undefined) return '—';
  const [whole = '0', frac = ''] = v.replace('-', '').split('.');
  const f = decimals === undefined ? frac : frac.slice(0, decimals).padEnd(decimals, '0');
  return `${v.startsWith('-') ? '−' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f ? `.${f}` : ''}`;
}
/** An amount with its asset's usual precision: money always shows cents. */
export const quantity = (v: string | null | undefined, asset: string) => (['USD', 'EUR'].includes(asset) && (v?.split('.')[1]?.length ?? 0) < 2 ? amount(v, 2) : amount(v));
export const usd = (v: string | null | undefined) => (v === null || v === undefined ? '—' : `$${amount(v, 2)}`);
export const compactUsd = (n: number) => `$${Intl.NumberFormat('en-US', { notation: n >= 10_000 ? 'compact' : 'standard', maximumFractionDigits: 1 }).format(n)}`;
export const dateTime = (v: string) => new Date(v).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export function ago(v: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(v).getTime()) / 1000));
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86_400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
}
export const short = (s: string) => (s.length > 18 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s);

/** SOURCE_OF_FUNDS becomes "Source of funds". */
export const label = (s: string) => (s.charAt(0) + s.slice(1).toLowerCase().replaceAll('_', ' ')).replace(/\bpep\b/i, 'and PEP').replace(/^and PEP/, 'PEP');

export const KIND: Record<string, string> = { FIAT_PAYMENT: 'Payment', CRYPTO_WITHDRAWAL: 'Withdrawal', CONVERSION: 'Conversion', INVESTMENT_REDEMPTION: 'Redemption' };
export const ROLE: Record<string, string> = { ORG_ADMIN: 'Administrator', TREASURER: 'Treasurer', APPROVER: 'Approver', ORG_COMPLIANCE: 'Compliance', AUDITOR: 'Auditor', PLATFORM_ADMIN: 'Platform administrator', PLATFORM_COMPLIANCE: 'Platform compliance' };
export type Tone = 'good' | 'warning' | 'critical' | 'info' | 'neutral';
export const STATUS: Record<string, [string, Tone]> = {
  INITIATED: ['Checking', 'info'], ACCOUNT_VERIFIED: ['Account verified', 'info'], FUNDS_VALIDATED: ['Funds validated', 'info'], COMPLIANCE_HOLD: ['Compliance hold', 'warning'], BLOCKED: ['Blocked', 'critical'],
  PENDING_APPROVAL: ['Awaiting approval', 'warning'], REJECTED: ['Rejected', 'critical'], CANCELLED: ['Cancelled', 'neutral'], AUTHORIZED: ['Authorized', 'info'], SUBMITTING: ['Submitting', 'info'],
  SUBMITTED: ['Awaiting settlement', 'info'], NEEDS_REVIEW: ['Needs review', 'warning'], FAILED: ['Failed', 'critical'], SETTLED: ['Settled', 'good'], RECONCILED: ['Reconciled', 'good'], RETURNED: ['Returned', 'critical'],
  DRAFT: ['Not submitted', 'neutral'], PENDING_REVIEW: ['Under review', 'warning'], APPROVED: ['Approved', 'good'], SUSPENDED: ['Suspended', 'critical'], PENDING: ['Pending', 'warning'], VERIFIED: ['Verified', 'good'],
  ACTIVE: ['Active', 'good'], REVOKED: ['Revoked', 'neutral'], EXPIRED: ['Expired', 'neutral'], INVITED: ['Invited', 'warning'], DISABLED: ['Disabled', 'neutral'], ONLINE: ['Online', 'good'], ERROR: ['Error', 'critical'], NOT_CONNECTED: ['Not connected', 'neutral'], CONNECTED: ['Connected', 'good'],
  OPEN: ['Open', 'warning'], CLEARED: ['Cleared', 'good'], ESCALATED: ['Escalated', 'critical'], PASS: ['Pass', 'good'], REVIEW: ['Review', 'warning'], FAIL: ['Fail', 'critical'], UNPROVEN: ['Ownership not proven', 'warning'],
};
