import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Module } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { base32, encrypt, totp } from '../src/common/crypto.js';
import { PrismaService } from '../src/database/prisma.service.js';
import type { UserRole } from '../src/generated/prisma/client.js';
import { SettlementWorker } from '../src/transactions/settlement.worker.js';
import { BankDouble, ChainDouble, CustodyDouble, RatesDouble, ScreeningDouble } from './doubles.js';

export const MASTER_KEY = randomBytes(32).toString('base64');
export const PASSWORD = 'correct horse battery staple';
export interface Actor { id: string; email: string; secret: string; token: string; orgId: string | null }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Res = { status: number; body: any; headers: Headers };

export async function start(name: string, redisUrl = '', extra: Record<string, string> = {}) {
  const adminUrl = process.env.TEST_ADMIN_URL!;
  const dbName = `treasury_test_${name}_${randomBytes(3).toString('hex')}`;
  // CREATE DATABASE from a template fails while another suite is copying it, so suites take turns.
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query('select pg_advisory_lock(42)');
  await admin.query(`create database "${dbName}" template "${process.env.TEST_TEMPLATE}"`);
  await admin.query('select pg_advisory_unlock(42)');
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  Object.assign(process.env, {
    APP_ENV: 'sandbox', WEB_ORIGIN: 'http://localhost:3000', DATABASE_URL: url.href, JWT_SECRET: randomBytes(48).toString('hex'), MASTER_KEY, WORKER_ENABLED: 'false', LOG_LEVEL: 'silent',
    PROHIBITED_COUNTRIES: 'KP,IR', HIGH_RISK_COUNTRIES: 'RU', REDIS_URL: redisUrl, SMTP_URL: '', EMAIL_FROM: '', ALERT_EMAIL: '', METRICS_TOKEN: '', OIDC_ISSUER_HOSTS: '', ...extra,
  });

  const doubles = { banking: new BankDouble(), custody: new CustodyDouble(), screening: new ScreeningDouble(), rates: new RatesDouble(), chain: new ChainDouble() };
  const { AppModule } = await import('../src/app.module.js');
  const { configureApp } = await import('../src/app.js');
  const { Integrations } = await import('../src/integrations/registry.js');
  @Module({ imports: [AppModule] })
  class TestModule {}
  /** One API server. A second one shares the database, as in a deployment with several instances. */
  async function serve() {
    const app: INestApplication = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
    configureApp(app);
    Object.assign(app.get(Integrations).adapters, { ...doubles, chains: new Map([['ethereum', doubles.chain]]) });
    await app.listen(0, '127.0.0.1');
    return { app, origin: `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}` };
  }
  const { app, origin } = await serve();
  const db = app.get(PrismaService);
  const worker = app.get(SettlementWorker);

  async function call(method: string, path: string, opts: { as?: Actor; token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
    const token = opts.token ?? opts.as?.token;
    const res = await fetch(`${origin}/api/v1${path}`, { method, headers: { ...(opts.body !== undefined && { 'Content-Type': 'application/json' }), ...(token && { Authorization: `Bearer ${token}` }), ...opts.headers }, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  }
  /** A usable code now. Clears the replay marker, because a test cannot wait 30 seconds between actions. */
  async function otp(a: Actor) {
    await db.user.update({ where: { id: a.id }, data: { mfaLastStep: null } });
    return totp(a.secret);
  }
  const passwordHash = await hash(PASSWORD);
  async function user(role: UserRole, orgId: string | null): Promise<Actor> {
    const id = randomUUID();
    const secret = base32(randomBytes(20));
    const email = `${role.toLowerCase()}-${id.slice(0, 8)}@example.test`;
    await db.user.create({ data: { id, email, fullName: `${role} ${id.slice(0, 4)}`, role, organizationId: orgId, status: 'ACTIVE', passwordHash, mfaSecretEnc: encrypt(secret, MASTER_KEY, id), mfaEnabledAt: new Date() } });
    const a: Actor = { id, email, secret, token: '', orgId };
    // Direct session, so suites are not slowed or limited by the login rate limit. Login has its own tests.
    const session = await db.session.create({ data: { userId: id, refreshHash: randomUUID(), mfaVerified: true, expiresAt: new Date(Date.now() + 3_600_000) } });
    const { JwtService } = await import('@nestjs/jwt');
    a.token = app.get(JwtService, { strict: false }).sign({ sub: id, sid: session.id });
    return a;
  }
  async function organization() {
    const org = await db.organization.create({ data: { legalName: `Org ${randomUUID().slice(0, 6)}`, registrationNumber: randomUUID(), country: 'US', status: 'APPROVED' } });
    const [admin, treasurer, approver, approver2, auditor] = await Promise.all((['ORG_ADMIN', 'TREASURER', 'APPROVER', 'APPROVER', 'AUDITOR'] as const).map((r) => user(r, org.id)));
    return { org, admin: admin!, treasurer: treasurer!, approver: approver!, approver2: approver2!, auditor: auditor! };
  }
  /** An institution with a funded account of each kind, approved source of funds and approved payees. */
  async function fundedOrganization() {
    const o = await organization();
    const mk = (kind: 'BANK' | 'CUSTODY_WALLET') => db.financialAccount.create({ data: { organizationId: o.org.id, kind, label: kind, provider: 'double', externalId: randomUUID(), currency: kind === 'BANK' ? 'USD' : null, network: kind === 'BANK' ? null : 'ethereum', environment: 'sandbox', verification: 'VERIFIED', createdById: o.admin.id } });
    const [bank, wallet] = [await mk('BANK'), await mk('CUSTODY_WALLET')];
    for (const a of [bank, wallet]) await db.sourceOfFunds.create({ data: { organizationId: o.org.id, accountId: a.id, category: 'OPERATING_REVENUE', description: 'x', documentRef: 'd', status: 'APPROVED', validUntil: new Date(Date.now() + 86_400_000), createdById: o.admin.id } });
    const party = (country: string, kind: 'BANK' | 'CRYPTO') => db.counterparty.create({ data: { organizationId: o.org.id, kind, partyType: 'COMPANY', name: 'Acme GmbH', country, ...(kind === 'BANK' ? { externalAccountId: 'ext-1', currency: 'USD' } : { network: 'ethereum', address: '0x000000000000000000000000000000000000dEaD' }), status: 'APPROVED', createdById: o.treasurer.id, reviewedAt: new Date(Date.now() - 7 * 86_400_000) } });
    return { ...o, bank, wallet, payee: await party('DE', 'BANK'), address: await party('DE', 'CRYPTO'), party };
  }
  type Funded = Awaited<ReturnType<typeof fundedOrganization>>;
  const pay = (o: Funded, amount: string, over: Record<string, unknown> = {}, key: string = randomUUID(), as = o.treasurer) =>
    call('POST', '/transactions', { as, headers: { 'Idempotency-Key': key }, body: { kind: 'FIAT_PAYMENT', sourceAccountId: o.bank.id, counterpartyId: o.payee.id, asset: 'USD', amount, purpose: 'Invoice 1001', ...over } });
  const approve = async (a: Actor, id: string) => call('POST', `/transactions/${id}/approve`, { as: a, body: { otp: await otp(a) } });

  async function stop() {
    await app.close();
    await admin.query(`drop database if exists "${dbName}" with (force)`);
    await admin.end();
  }
  return { app, serve, db, worker, origin, doubles, call, otp, user, organization, fundedOrganization, pay, approve, stop };
}
export type Harness = Awaited<ReturnType<typeof start>>;
