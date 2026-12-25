// Last resort when no other compliance officer can help: npm run staff:recover -- --email a@b.c
// Needs access to the server and its database. Institution users are recovered by staff in the application instead.
import { parseArgs } from 'node:util';
import { AuditService } from '../audit/audit.service.js';
import { issueRecovery } from '../auth/recovery.js';
import { loadEnv } from '../config/env.js';
import { PrismaService } from '../database/prisma.service.js';

const { values: v } = parseArgs({ options: { email: { type: 'string' } } });
if (!v.email) {
  console.error('Usage: --email <email>');
  process.exit(1);
}
const env = loadEnv();
const db = new PrismaService(env);
const audit = new AuditService(db);
try {
  const user = await db.user.findUnique({ where: { email: v.email.toLowerCase() } });
  if (!user || user.organizationId) throw new Error('No platform staff member has this email');
  const { token } = await db.$transaction((tx) => issueRecovery(tx, audit, user, null));
  console.log(`Recovery link, valid for one hour and usable once. Share it over a secure channel:\n${env.WEB_ORIGIN}/recover#${token}`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
await db.$disconnect();
