// Fills an empty database with an invented company. Money movements go through the real API, so checks, approvals,
// ledger and audit entries are produced by the product itself.
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { hash } from '@node-rs/argon2';
import { randomBytes, randomUUID } from 'node:crypto';
import { base32, encrypt, totp } from '../src/common/crypto.js';
import { ENV, type Env } from '../src/config/env.js';
import { PrismaService } from '../src/database/prisma.service.js';
import type { UserRole } from '../src/generated/prisma/client.js';
import { SettlementWorker } from '../src/transactions/settlement.worker.js';
import { type DemoProviders, RETURNING_PAYEE } from './providers.js';

export interface Person { id: string; name: string; email: string; role: UserRole; does: string; secret: string }
type Signed = Person & { token: string };
export const COMPANY = 'Alder & Finch Trading (Demo)';
const NOTE = 'Demo data: reviewed against the invented documents';

export async function seed(app: INestApplication, origin: string, providers: DemoProviders) {
  const db = app.get(PrismaService);
  const env = app.get<Env>(ENV);
  const worker = app.get(SettlementWorker);
  const password = `demo-${randomBytes(9).toString('base64url')}`;
  const passwordHash = await hash(password);

  async function call<T = { id: string }>(method: string, path: string, as?: Signed, body?: object): Promise<T> {
    const res = await fetch(`${origin}/api/v1${path}`, { method, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), ...(as && { Authorization: `Bearer ${as.token}` }) }, body: body && JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Demo data: ${method} ${path} answered ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }
  /** Codes work once per 30 seconds; the seed does in a second what takes people minutes. */
  async function otp(p: Signed) {
    await db.user.update({ where: { id: p.id }, data: { mfaLastStep: null } });
    return totp(p.secret);
  }
  async function person(name: string, role: UserRole, does: string, organizationId: string | null, existing?: string): Promise<Signed> {
    const id = existing ?? randomUUID();
    const secret = base32(randomBytes(20));
    const email = `${name.split(' ')[0]!.toLowerCase()}@demo.example`;
    const mfa = { mfaSecretEnc: encrypt(secret, env.MASTER_KEY, id), mfaEnabledAt: new Date() };
    if (existing) await db.user.update({ where: { id }, data: mfa });
    else await db.user.create({ data: { id, email, fullName: name, role, organizationId, status: 'ACTIVE', passwordHash, ...mfa } });
    const session = await db.session.create({ data: { userId: id, refreshHash: randomUUID(), mfaVerified: true, expiresAt: new Date(Date.now() + 600_000) } });
    return { id, name, email, role, does, secret, token: app.get(JwtService, { strict: false }).sign({ sub: id, sid: session.id }) };
  }

  providers.clock.instant = true;
  const officer = await person('Olivia Officer', 'PLATFORM_COMPLIANCE', 'Works for you, the platform: reviews companies, held payments and returned payments', null);

  const { organizationId } = await call<{ organizationId: string }>('POST', '/organizations/register', undefined, { legalName: COMPANY, registrationNumber: 'DEMO-000001', country: 'US', adminName: 'Adam Admin', adminEmail: 'adam@demo.example', password });
  const adam = await db.user.findFirstOrThrow({ where: { organizationId } });
  const admin = await person('Adam Admin', 'ORG_ADMIN', 'Runs the company account: members, accounts, settings', organizationId, adam.id);
  const treasurer = await person('Tara Treasurer', 'TREASURER', 'Starts payments', organizationId);
  const approver = await person('Aaron Approver', 'APPROVER', 'Approves payments', organizationId);
  const second = await person('Bella Approver', 'APPROVER', 'Second approver, needed from USD 100,000', organizationId);
  const auditor = await person('Umar Auditor', 'AUDITOR', 'Can look at everything and change nothing', organizationId);
  providers.assign(organizationId);

  const decision = async () => ({ decision: 'APPROVE', note: NOTE, otp: await otp(officer) });
  await call('POST', '/organizations/me/owners', admin, { fullName: 'Fiona Founder', birthDate: '1975-04-12', nationality: 'US', ownershipPercent: 70, isController: true, documentRef: 'DEMO-DOC-1' });
  await call('POST', '/organizations/me/owners', admin, { fullName: 'Ian Investor', birthDate: '1968-09-30', nationality: 'GB', ownershipPercent: 30, isController: false, documentRef: 'DEMO-DOC-2' });
  await call('POST', '/organizations/me/submit', admin);
  await call('POST', `/staff/organizations/${organizationId}/decision`, officer, { ...(await decision()), decision: 'APPROVED' });

  const usd = await call('POST', '/accounts/bank', admin, { label: 'Operating account (demo)', externalId: 'DEMO-BANK-USD' });
  const eur = await call('POST', '/accounts/bank', admin, { label: 'Euro suppliers (demo)', externalId: 'DEMO-BANK-EUR' });
  const vault = await call('POST', '/accounts/custody', admin, { label: 'Treasury vault (demo)', externalId: 'DEMO-VAULT-1', network: 'ethereum' });
  await call('POST', '/accounts/custody', admin, { label: 'Reserve vault (demo)', externalId: 'DEMO-VAULT-2', network: 'ethereum' });
  for (const a of [usd, eur, vault]) await call('POST', '/compliance/funds', admin, { accountId: a.id, category: 'OPERATING_REVENUE', description: 'Invented trading income of the demo company', documentRef: 'DEMO-DOC-3' });
  for (const f of await call<{ id: string }[]>('GET', '/staff/funds', officer)) await call('POST', `/staff/funds/${f.id}/decision`, officer, await decision());

  async function payee(name: string, country: string, where: object, review = true) {
    const c = await call('POST', '/counterparties', treasurer, { partyType: 'COMPANY', name, country, ...where });
    if (review) await call('POST', `/counterparties/${c.id}/review`, approver, { approve: true, otp: await otp(approver) });
    return c.id;
  }
  const bankPayee = (n: string, currency = 'USD') => ({ kind: 'BANK', externalAccountId: `DEMO-PAYEE-${n}`, currency });
  const office = await payee('Sample Office Supplies', 'US', bankPayee('1'));
  const freight = await payee('Beispiel Fracht GmbH', 'DE', bankPayee('2', 'EUR'));
  const machines = await payee('Example Machinery Co', 'US', bankPayee('3'));
  const closed = await payee('Closed Account Example Ltd', 'GB', { kind: 'BANK', externalAccountId: RETURNING_PAYEE, currency: 'USD' });
  const listed = await payee('Sanctioned Example Holdings', 'AE', bankPayee('5'));
  const supplier = await payee('Example Chip Supplier', 'SG', { kind: 'CRYPTO', network: 'ethereum', address: `0x${'0'.repeat(36)}3003` });
  await payee('Waiting Review Example Ltd', 'IE', bankPayee('6'), false);

  // Few and above the reporting threshold on purpose: more in one day would trip the volume and splitting rules live on stage.
  const start = (sourceAccountId: string, counterpartyId: string, asset: string, amount: string, purpose: string, kind = 'FIAT_PAYMENT') => call<{ id: string; status: string }>('POST', '/transactions', treasurer, { kind, sourceAccountId, counterpartyId, asset, amount, purpose });
  async function complete(t: { id: string; status: string }, end: string) {
    await call('POST', `/transactions/${t.id}/approve`, approver, { otp: await otp(approver) });
    for (let i = 0; ; i++) {
      const { status } = await db.transaction.findUniqueOrThrow({ where: { id: t.id } });
      if (status === end) return;
      if (i === 20) throw new Error(`Demo data: a payment stopped at ${status} instead of ${end}`);
      await worker.tick();
    }
  }
  await complete(await start(usd.id, office, 'USD', '48250.00', 'Office fit-out, invoice 7781'), 'RECONCILED');
  await complete(await start(eur.id, freight, 'EUR', '32000.00', 'Freight for November, invoice F-310'), 'RECONCILED');
  await complete(await start(vault.id, supplier, 'USDC', '75000', 'Chip order 55, first half', 'CRYPTO_WITHDRAWAL'), 'RECONCILED');
  await complete(await start(usd.id, closed, 'USD', '86400.00', 'Annual software licence, invoice 90'), 'NEEDS_REVIEW');
  await start(usd.id, machines, 'USD', '250000.00', 'New packing machine, contract 14');
  await start(usd.id, listed, 'USD', '40000.00', 'Consulting, invoice 3');
  await start(usd.id, office, 'USD', '18900.00', 'Office chairs, invoice 7802');

  // The seed's sign-ins end here, and nobody's code is marked as used.
  await db.session.updateMany({ where: { revokedAt: null }, data: { revokedAt: new Date() } });
  await db.user.updateMany({ data: { mfaLastStep: null } });
  providers.clock.instant = false;
  const people: Person[] = [treasurer, approver, second, officer, admin, auditor].map(({ token: _, ...p }) => p);
  return { organizationId, password, people };
}
