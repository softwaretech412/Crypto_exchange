import type { TransactionStatus as S } from '../generated/prisma/client.js';

/** The only permitted moves. Anything else is a bug and is refused. */
export const TRANSITIONS: Record<S, readonly S[]> = {
  INITIATED: ['ACCOUNT_VERIFIED', 'COMPLIANCE_HOLD', 'BLOCKED'],
  ACCOUNT_VERIFIED: ['FUNDS_VALIDATED', 'COMPLIANCE_HOLD', 'BLOCKED'],
  FUNDS_VALIDATED: ['PENDING_APPROVAL', 'COMPLIANCE_HOLD', 'BLOCKED'],
  COMPLIANCE_HOLD: ['PENDING_APPROVAL', 'BLOCKED'],
  PENDING_APPROVAL: ['AUTHORIZED', 'REJECTED', 'CANCELLED'],
  AUTHORIZED: ['SUBMITTING', 'FAILED'],
  SUBMITTING: ['SUBMITTED', 'AUTHORIZED', 'FAILED', 'NEEDS_REVIEW'],
  SUBMITTED: ['SETTLED', 'FAILED', 'NEEDS_REVIEW'],
  NEEDS_REVIEW: ['SUBMITTED', 'FAILED', 'RETURNED'],
  SETTLED: ['RECONCILED', 'NEEDS_REVIEW'],
  BLOCKED: [], REJECTED: [], CANCELLED: [], FAILED: [], RETURNED: [],
  RECONCILED: ['NEEDS_REVIEW'], // A bank can return a payment it has already reconciled.
};
export const canMove = (from: S, to: S) => TRANSITIONS[from].includes(to);
