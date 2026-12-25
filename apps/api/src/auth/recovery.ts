import type { AuditService } from '../audit/audit.service.js';
import { newToken, sha256 } from '../common/crypto.js';
import { conflict } from '../common/errors.js';
import type { Tx } from '../database/prisma.service.js';
import type { User } from '../generated/prisma/client.js';

const LINK_MS = 60 * 60_000;
/**
 * Whoever holds a recovery link can become that user. So after a recovery the account can only read for a day, which gives
 * the institution time to notice one it did not ask for.
 */
export const HOLD_MS = 24 * 3_600_000;

export const heldUntil = (u: Pick<User, 'recoveredAt'>): Date | null => {
  const end = u.recoveredAt && new Date(u.recoveredAt.getTime() + HOLD_MS);
  return end && end > new Date() ? end : null;
};

/** Creates the link's token. Nothing changes for the user until the link is used; a newer link replaces an older one. */
export async function issueRecovery(tx: Tx, audit: AuditService, user: User, actorId: string | null, ip?: string) {
  if (user.status !== 'ACTIVE') throw conflict('NOT_ACTIVE', 'Only an active account can be recovered');
  const token = newToken();
  const expiresAt = new Date(Date.now() + LINK_MS);
  await tx.user.update({ where: { id: user.id }, data: { recoveryTokenHash: sha256(token), recoveryExpiresAt: expiresAt } });
  await audit.record(tx, { organizationId: user.organizationId, actorId, action: 'auth.recovery_issued', entityType: 'User', entityId: user.id, ip });
  return { token, expiresAt };
}
