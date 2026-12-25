import type { Principal } from '../auth/auth.service.js';
import { Injectable } from '@nestjs/common';
import { canonicalJson, sha256 } from '../common/crypto.js';
import { toWire } from '../common/serialize.js';
import { PrismaService, type Tx } from '../database/prisma.service.js';
import type { AuditLog, Prisma } from '../generated/prisma/client.js';

export interface AuditInput {
  organizationId?: string | null;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  data?: Record<string, unknown>;
  ip?: string | null;
}

const GENESIS = '0'.repeat(64);
const CHAIN_LOCK = 7_261_001;

const digest = (r: Omit<AuditLog, 'hash'>) =>
  sha256(canonicalJson({ ...r, sequence: r.sequence.toString(), createdAt: r.createdAt.toISOString() }));

@Injectable()
export class AuditService {
  constructor(private readonly db: PrismaService) {}

  /**
   * Appends to the hash chain inside the caller's transaction, so an action and its record commit together or
   * not at all. The lock serialises writers until commit; call this last, after locking business rows.
   */
  /** A staff rationale. It has no organization ID, so an institution's own audit view never contains it. */
  staffNote(tx: Tx, p: Principal, entityType: string, entityId: string, decision: string, note: string) {
    return this.record(tx, { organizationId: null, actorId: p.userId, action: 'compliance.decision', entityType, entityId, data: { decision, note }, ip: p.ip });
  }

  async record(tx: Tx, input: AuditInput): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CHAIN_LOCK}::bigint)`;
    const last = await tx.auditLog.findFirst({ orderBy: { sequence: 'desc' } });
    const row = {
      sequence: (last?.sequence ?? 0n) + 1n,
      organizationId: input.organizationId ?? null,
      actorId: input.actorId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      data: JSON.parse(JSON.stringify(toWire(input.data ?? {}))) as Prisma.JsonObject,
      ip: input.ip ?? null,
      createdAt: new Date(),
      previousHash: last?.hash ?? GENESIS,
    };
    await tx.auditLog.create({ data: { ...row, hash: digest(row) } });
  }

  /** Recomputes the whole chain. */
  async verify(): Promise<{ valid: boolean; entries: number; brokenAt: string | null; head: string }> {
    let previous = GENESIS;
    let cursor = 0n;
    let entries = 0;
    for (;;) {
      const page = await this.db.auditLog.findMany({ where: { sequence: { gt: cursor } }, orderBy: { sequence: 'asc' }, take: 1000 });
      for (const { hash, ...row } of page) {
        if (row.sequence !== cursor + 1n || row.previousHash !== previous || digest(row) !== hash)
          return { valid: false, entries, brokenAt: (cursor + 1n).toString(), head: previous };
        previous = hash;
        cursor = row.sequence;
        entries++;
      }
      if (page.length < 1000) return { valid: true, entries, brokenAt: null, head: previous };
    }
  }
}
