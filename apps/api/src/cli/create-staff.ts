// Creates a platform staff invitation: npm run staff:create -- --email a@b.c --name "A B" --role PLATFORM_COMPLIANCE
import { parseArgs } from 'node:util';
import { AuditService } from '../audit/audit.service.js';
import { newToken, sha256 } from '../common/crypto.js';
import { loadEnv } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';

const { values: v } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, role: { type: 'string', default: 'PLATFORM_COMPLIANCE' } } });
if (!v.email || !v.name || (v.role !== 'PLATFORM_COMPLIANCE' && v.role !== 'PLATFORM_ADMIN')) {
  console.error('Usage: --email <email> --name <full name> [--role PLATFORM_COMPLIANCE|PLATFORM_ADMIN]');
  process.exit(1);
}
const env = loadEnv();
const db = new PrismaService(env);
const audit = new AuditService(db);
const token = newToken();
const role = v.role;
await db.$transaction(async (tx) => {
  const u = await tx.user.create({ data: { email: v.email!.toLowerCase(), fullName: v.name!, role, inviteTokenHash: sha256(token), inviteExpiresAt: new Date(Date.now() + 72 * 3_600_000) } });
  await audit.record(tx, { action: 'staff.invited', entityType: 'User', entityId: u.id, data: { role } });
});
console.log(`Invitation, valid for 72 hours. Share it over a secure channel:\n${env.WEB_ORIGIN}/invite#${token}`);
await db.$disconnect();
