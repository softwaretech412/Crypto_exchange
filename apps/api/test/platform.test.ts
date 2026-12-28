import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Agent, createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { totp } from '../src/common/crypto.js';
import { AlertsService } from '../src/ops/ops.module.js';
import { dec, mailDouble } from './doubles.js';
import { type Actor, type Harness, PASSWORD, start } from './harness.js';

const TOKEN = 'm'.repeat(40);
const OPS = 'ops@example.test';
let h: Harness;
let mail: Awaited<ReturnType<typeof mailDouble>>;
before(async () => {
  mail = await mailDouble();
  h = await start('platform', '', { SMTP_URL: mail.url, EMAIL_FROM: 'no-reply@example.test', ALERT_EMAIL: OPS, METRICS_TOKEN: TOKEN, OIDC_ISSUER_HOSTS: '127.0.0.1' });
});
after(async () => { await h.stop(); mail.close(); });

const newEmail = () => `${randomUUID().slice(0, 8)}@example.test`;
const invite = (as: Actor, role: string, email = newEmail()) => h.call('POST', '/organizations/me/members', { as, body: { fullName: 'New Person', email, role } }).then((r) => ({ ...r, email }));
const waiting = async (as: Actor, email: string) => ((await h.call('GET', '/organizations/me/access-requests', { as })).body as { id: string; email: string; decidedBy: string }[]).find((r) => r.email === email);
const decide = async (as: Actor, id: string, decision = 'APPROVE') => h.call('POST', `/organizations/me/access-requests/${id}/decision`, { as, body: { decision, otp: await h.otp(as) } });
const staffDecide = async (as: Actor, id: string, decision = 'APPROVE') => h.call('POST', `/staff/access-requests/${id}/decision`, { as, body: { decision, otp: await h.otp(as), note: 'Called the company register number' } });
const linkIn = (to: string, page: string) => new RegExp(`http://localhost:3000/${page}#([\\w-]+)`).exec(mail.find(to)?.text ?? '')?.[1];

describe('second approval for access', () => {
  it('creates no account until a second person approves, then emails the link to the new member only', async () => {
    const o = await h.organization();
    const r = await invite(o.admin, 'TREASURER');
    assert.deepEqual(r.body, { status: 'WAITING_FOR_APPROVAL', decidedBy: 'INSTITUTION' });
    assert.equal(await h.db.user.count({ where: { email: r.email } }), 0);
    const { id } = (await waiting(o.approver, r.email))!;
    assert.equal((await decide(o.admin, id)).body.error.code, 'SEPARATION_OF_DUTIES');
    for (const who of [o.treasurer, o.auditor]) assert.equal((await decide(who, id)).status, 403);
    assert.equal((await h.call('POST', `/organizations/me/access-requests/${id}/decision`, { as: o.approver, body: { decision: 'APPROVE', otp: '000000' } })).body.error.code, 'INVALID_OTP');
    const ok = await decide(o.approver, id);
    assert.deepEqual(ok.body, { status: 'APPROVED', emailed: true }, 'the approver never sees the link');
    assert.equal((await decide(o.approver2, id)).body.error.code, 'ALREADY_DECIDED');
    assert.equal((await h.call('POST', '/auth/invite/accept', { body: { token: linkIn(r.email, 'invite'), password: PASSWORD } })).status, 204);
    const actions = (await h.db.auditLog.findMany({ where: { organizationId: o.org.id } })).map((a) => a.action);
    for (const a of ['member.requested', 'member.approved', 'member.link_created', 'auth.invite_accepted']) assert.ok(actions.includes(a), a);
  });

  it('covers every role with power, and only one of two approvers at once wins', async () => {
    const o = await h.organization();
    for (const role of ['ORG_ADMIN', 'APPROVER', 'ORG_COMPLIANCE']) assert.equal((await invite(o.admin, role)).body.status, 'WAITING_FOR_APPROVAL');
    const auditor = await invite(o.admin, 'AUDITOR');
    assert.deepEqual([auditor.body.status, auditor.body.emailed, auditor.body.inviteToken], ['INVITED', true, undefined]);
    const r = await invite(o.admin, 'TREASURER');
    assert.equal((await invite(o.admin, 'APPROVER', r.email)).body.error.code, 'ALREADY_REQUESTED');
    const { id } = (await waiting(o.admin, r.email))!;
    assert.deepEqual((await Promise.all([decide(o.approver, id), decide(o.approver2, id)])).map((x) => x.status).sort(), [200, 409]);
    assert.equal(await h.db.user.count({ where: { email: r.email } }), 1);
  });

  it('refuses rejected, withdrawn and expired requests, other institutions, and a requester who has left', async () => {
    const [o, other] = await Promise.all([h.organization(), h.organization()]);
    const ask = async () => (await waiting(o.approver, (await invite(o.admin, 'TREASURER')).email))!.id;
    const rejected = await ask();
    assert.equal((await decide(other.approver, rejected)).status, 404);
    assert.equal((await decide(o.approver, rejected, 'REJECT')).body.status, 'REJECTED');
    const withdrawn = await ask();
    assert.equal((await h.call('POST', `/organizations/me/access-requests/${withdrawn}/withdraw`, { as: other.admin })).status, 404);
    assert.equal((await h.call('POST', `/organizations/me/access-requests/${withdrawn}/withdraw`, { as: o.admin })).status, 204);
    const expired = await ask();
    await h.db.accessRequest.update({ where: { id: expired }, data: { expiresAt: new Date(Date.now() - 1000) } });
    for (const id of [rejected, withdrawn, expired]) assert.equal((await decide(o.approver, id)).body.error.code, 'ALREADY_DECIDED');
    const orphan = await ask();
    await h.db.user.update({ where: { id: o.admin.id }, data: { status: 'DISABLED' } });
    assert.equal((await decide(o.approver, orphan)).status, 409);
  });

  it('sends the first members of a new institution to platform staff', async () => {
    const org = await h.db.organization.create({ data: { legalName: 'Solo Ltd', registrationNumber: randomUUID(), country: 'GB' } });
    const admin = await h.user('ORG_ADMIN', org.id);
    const staff = await h.user('PLATFORM_ADMIN', null);
    const first = await invite(admin, 'APPROVER');
    assert.equal(first.body.decidedBy, 'PLATFORM');
    // An auditor invited alone must not become the second person.
    await h.user('AUDITOR', org.id);
    const { id } = (await waiting(admin, first.email))!;
    assert.ok((await h.call('GET', '/staff/access-requests', { as: staff })).body.some((r: { id: string }) => r.id === id));
    assert.equal((await staffDecide(staff, id)).body.emailed, true);
    await h.user('APPROVER', org.id);
    const next = (await waiting(admin, (await invite(admin, 'TREASURER')).email))!;
    assert.equal(next.decidedBy, 'INSTITUTION');
    assert.equal((await staffDecide(staff, next.id)).body.error.code, 'INSTITUTION_DECIDES');
  });

  it('replaces an invitation link, and says so when the mail server refuses', async () => {
    const o = await h.organization();
    const { email } = await invite(o.admin, 'AUDITOR');
    const old = linkIn(email, 'invite');
    const { id } = await h.db.user.findUniqueOrThrow({ where: { email } });
    const again = () => h.call('POST', `/organizations/me/members/${id}/invitation`, { as: o.admin });
    assert.equal((await again()).body.emailed, true);
    assert.equal((await h.call('POST', '/auth/invite/accept', { body: { token: old, password: PASSWORD } })).status, 422);
    mail.refuse = true;
    const failed = await again();
    mail.refuse = false;
    assert.deepEqual([failed.status, failed.body.inviteToken], [502, undefined]);
  });

  it('takes two officers to recover an account, and emails the link and a notice', async () => {
    const o = await h.organization();
    const [a, b] = [await h.user('PLATFORM_COMPLIANCE', null), await h.user('PLATFORM_COMPLIANCE', null)];
    const ask = async (email: string) => (await h.call('POST', '/staff/recovery', { as: a, body: { email, otp: await h.otp(a), note: 'Called back on the number on file' } })).body.id as string;
    const id = await ask(o.approver.email);
    assert.equal((await staffDecide(a, id)).body.error.code, 'SEPARATION_OF_DUTIES');
    assert.equal((await h.db.user.findUniqueOrThrow({ where: { id: o.approver.id } })).recoveryTokenHash, null);
    assert.equal((await staffDecide(b, await ask(b.email))).body.error.code, 'SEPARATION_OF_DUTIES', 'nor for yourself');
    const ok = await staffDecide(b, id);
    assert.deepEqual([ok.body.emailed, ok.body.recoveryToken], [true, undefined]);
    assert.equal((await h.call('POST', '/auth/recover', { body: { token: linkIn(o.approver.email, 'recover'), password: PASSWORD } })).status, 204);
    await new Promise((r) => setTimeout(r, 300));
    for (const to of [o.approver.email, o.admin.email]) assert.match(mail.find(to)!.subject, /An account was recovered/);
  });
});

describe('software clients', () => {
  const create = async (as: Actor, scopes: string[]) => h.call('POST', '/organizations/me/api-clients', { as, body: { name: 'ERP', scopes, days: 30, otp: await h.otp(as) } });
  const token = (id: string, secret: string) => fetch(`${h.origin}/api/v1/oauth/token`, { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` }, body: new URLSearchParams({ grant_type: 'client_credentials' }) });

  it('read only what they were given, in their own institution, until revoked', async () => {
    const [o, other] = await Promise.all([h.fundedOrganization(), h.fundedOrganization()]);
    const { body: foreign } = await h.pay(other, '5');
    const { body: t } = await h.pay(o, '5');
    const { body: c } = await create(o.admin, ['transactions:read']);
    const res = await token(c.clientId, c.clientSecret);
    const body = (await res.json()) as { access_token: string; token_type: string; scope: string };
    assert.deepEqual([res.status, body.token_type, body.scope, res.headers.get('cache-control')], [200, 'Bearer', 'transactions:read', 'no-store']);
    const get = (method: string, path: string, data?: unknown) => h.call(method, path, { token: body.access_token, body: data, headers: { 'Idempotency-Key': randomUUID() } });
    assert.equal((await get('GET', `/transactions/${t.id}`)).status, 200);
    assert.equal((await get('GET', `/transactions/${foreign.id}`)).status, 404);
    for (const path of ['/accounts', '/audit', '/auth/me', '/organizations/me/api-clients']) assert.equal((await get('GET', path)).status, 403, path);
    assert.equal((await get('POST', '/transactions', {})).status, 403);
    assert.equal((await get('POST', `/transactions/${t.id}/approve`, { otp: '123456' })).status, 403);
    assert.equal((await h.call('DELETE', `/organizations/me/api-clients/${c.clientId}`, { as: other.admin })).status, 404);
    assert.equal((await h.call('DELETE', `/organizations/me/api-clients/${c.clientId}`, { as: o.admin })).status, 204);
    assert.equal((await get('GET', `/transactions/${t.id}`)).status, 401, 'at once, not when the token ends');
    assert.deepEqual([(await token(c.clientId, c.clientSecret)).status, (await token(randomUUID(), 'x')).status, (await token('not-an-id', 'x')).status], [401, 401, 401]);
  });

  it('cannot change anything, even with a permission that a person could use to do so', async () => {
    const o = await h.fundedOrganization();
    const { body: c } = await create(o.admin, ['accounts:read']);
    const { access_token } = (await (await token(c.clientId, c.clientSecret)).json()) as { access_token: string };
    assert.equal((await h.call('GET', '/accounts', { token: access_token })).status, 200);
    assert.equal((await h.call('POST', `/accounts/${o.bank.id}/refresh`, { token: access_token })).status, 403);
    assert.equal((await create(o.admin, ['transactions:initiate'])).body.error.code, 'VALIDATION_FAILED');
    assert.equal((await create(o.treasurer, ['accounts:read'])).status, 403);
    const listed = JSON.stringify((await h.call('GET', '/organizations/me/api-clients', { as: o.admin })).body);
    assert.ok(!listed.includes('secretHash') && !listed.includes(c.clientSecret));
    await h.db.apiClient.update({ where: { id: c.clientId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await h.call('GET', '/accounts', { token: access_token })).status, 401);
  });
});

describe('single sign-on', () => {
  /** An identity provider that signs real tokens. `claims` is what it says about the person. */
  async function provider() {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const p = { issuer: '', claims: {} as Record<string, unknown>, nonce: '', audience: 'app', challenge: '', close: () => server.close() };
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => { body += c.toString(); });
      req.on('end', () => void (async () => {
        const send = (o: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
        if (req.url === '/.well-known/openid-configuration') return send({ issuer: p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, jwks_uri: `${p.issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'] });
        if (req.url === '/jwks') return send({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256', use: 'sig' }] });
        assert.ok(new URLSearchParams(body).get('code_verifier'));
        const id_token = await new SignJWT({ ...p.claims, nonce: p.nonce }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(p.issuer).setAudience(p.audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
        send({ access_token: 'x', token_type: 'Bearer', id_token });
      })());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    p.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return p;
  }
  let idp: Awaited<ReturnType<typeof provider>>;
  before(async () => { idp = await provider(); });
  after(() => idp.close());
  const configure = async (as: Actor, over: Record<string, unknown> = {}) => h.call('PUT', '/organizations/me/sso', { as, body: { issuer: idp.issuer, clientId: 'app', clientSecret: 'top-secret', required: false, otp: await h.otp(as), ...over } });
  /** What the browser does: start, visit the provider, come back. A different client each time, because of the rate limit. */
  async function signOn(email: string, tamper: { state?: string; nonce?: string } = {}) {
    const ip = { 'X-Forwarded-For': `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` };
    const begun = await h.call('POST', '/auth/sso/start', { body: { email }, headers: ip });
    if (begun.status !== 200) return { code: begun.body.error.code as string };
    const q = new URL(begun.body.url).searchParams;
    assert.equal(q.get('code_challenge_method'), 'S256');
    idp.nonce = tamper.nonce ?? q.get('nonce')!;
    const cookie = begun.headers.get('set-cookie')!.split(';')[0]!;
    const back = await fetch(`${h.origin}/api/v1/auth/sso/callback?code=c&state=${tamper.state ?? q.get('state')}`, { redirect: 'manual', headers: { cookie, ...ip } });
    const to = back.headers.get('location')!;
    const refresh = back.headers.getSetCookie().find((c) => c.startsWith('treasury_refresh='));
    return { code: to.split('#sso=')[1], refresh: refresh?.split(';')[0] };
  }

  it('replaces the password but still needs the person\'s own authenticator', async () => {
    const o = await h.fundedOrganization();
    assert.equal((await configure(o.admin)).status, 200);
    idp.claims = { sub: 'u-1', email: o.treasurer.email.toUpperCase(), email_verified: true };
    const r = await signOn(o.treasurer.email);
    assert.equal(r.code, undefined);
    const { body: t } = await h.call('POST', '/auth/refresh', { headers: { cookie: r.refresh! } });
    assert.equal((await h.call('GET', '/transactions', { token: t.accessToken })).body.error.code, 'MFA_ENROLMENT_REQUIRED');
    const me = (await h.call('GET', '/auth/me', { token: t.accessToken })).body;
    assert.deepEqual([me.mfa, me.mfaSetUp], [false, true]);
    assert.equal((await h.call('POST', '/auth/mfa/setup', { token: t.accessToken })).body.error.code, 'MFA_ALREADY_ENABLED', 'no new authenticator either');
    assert.equal((await h.call('POST', '/auth/mfa/verify', { token: t.accessToken, body: { otp: '000000' } })).status, 403);
    await h.otp(o.treasurer);
    assert.equal((await h.call('POST', '/auth/mfa/verify', { token: t.accessToken, body: { otp: totp(o.treasurer.secret) } })).status, 200);
    assert.equal((await h.call('GET', '/transactions', { token: t.accessToken })).status, 200);
  });

  it('matches people inside one institution, by permanent ID after the first time', async () => {
    const [o, other] = await Promise.all([h.organization(), h.organization()]);
    await configure(o.admin);
    idp.claims = { sub: 'u-2', email: other.approver.email, email_verified: true };
    assert.equal((await signOn(o.approver.email)).code, 'NO_ACCOUNT', 'a provider speaks for its own institution only');
    idp.claims = { sub: 'u-2', email: o.approver.email, email_verified: false };
    assert.equal((await signOn(o.approver.email)).code, 'NO_ACCOUNT');
    idp.claims = { sub: 'u-2', email: o.approver.email, email_verified: true };
    assert.equal((await signOn(o.approver.email)).code, undefined);
    idp.claims = { sub: 'u-3', email: o.approver.email, email_verified: true };
    assert.equal((await signOn(o.approver.email)).code, 'NO_ACCOUNT', 'the address was given to somebody else');
    await h.db.user.update({ where: { id: o.auditor.id }, data: { mfaEnabledAt: null } });
    idp.claims = { sub: 'u-4', email: o.auditor.email };
    assert.equal((await signOn(o.auditor.email)).code, 'SETUP_FIRST', 'a provider can never enrol an authenticator');
    assert.equal((await signOn(other.auditor.email)).code, 'SSO_NOT_AVAILABLE');
  });

  it('refuses a forged state, nonce or audience', async () => {
    const o = await h.organization();
    await configure(o.admin);
    idp.claims = { sub: 'u-5', email: o.auditor.email, email_verified: true };
    assert.equal((await signOn(o.auditor.email, { state: 'other' })).code, 'FAILED');
    assert.equal((await signOn(o.auditor.email, { nonce: 'other' })).code, 'FAILED');
    idp.audience = 'another-app';
    assert.equal((await signOn(o.auditor.email)).code, 'FAILED');
    idp.audience = 'app';
    const plain = await fetch(`${h.origin}/api/v1/auth/sso/callback?code=c&state=s`, { redirect: 'manual' });
    assert.match(plain.headers.get('location')!, /#sso=FAILED$/);
  });

  it('is set up by an administrator, with listed providers only, and can be made compulsory', async () => {
    const o = await h.organization();
    assert.equal((await configure(o.treasurer)).status, 403);
    assert.equal((await configure(o.admin, { otp: '000000' })).body.error.code, 'INVALID_OTP');
    for (const issuer of ['http://169.254.169.254/latest', 'https://evil.example']) assert.equal((await configure(o.admin, { issuer })).body.error.code, 'SSO_ISSUER_NOT_ALLOWED');
    const saved = await configure(o.admin, { required: true });
    assert.ok(!JSON.stringify(saved.body).includes('clientSecret') && !JSON.stringify(saved.body).includes('top-secret'));
    const login = async (a: Actor) => h.call('POST', '/auth/login', { body: { email: a.email, password: PASSWORD, otp: await h.otp(a) } });
    assert.equal((await login(o.treasurer)).body.error.code, 'SSO_REQUIRED');
    assert.equal((await login(o.admin)).status, 200, 'so that a broken provider can be repaired');
    assert.equal((await h.call('DELETE', '/organizations/me/sso', { as: o.admin })).status, 204);
    assert.equal((await login(o.treasurer)).status, 200);
  });
});

describe('incoming deposits', () => {
  it('are listed once each, per institution, with returns marked', async () => {
    const [o, other] = await Promise.all([h.fundedOrganization(), h.fundedOrganization()]);
    const { DepositsService } = await import('../src/accounts/deposits.service.js');
    const deposits = h.app.get(DepositsService, { strict: false });
    const sync = async (id: string) => deposits.sync(await h.db.financialAccount.findUniqueOrThrow({ where: { id } }));
    const occurredAt = new Date();
    h.doubles.banking.incoming = [{ externalId: 'b1', asset: 'USD', amount: dec('12500.5'), occurredAt, description: '=HYPERLINK("x")' }, { externalId: 'b2', asset: 'USD', amount: dec(20), occurredAt, isReturn: true }];
    await sync(o.bank.id);
    await sync(o.bank.id);
    const stale = await h.db.financialAccount.findUniqueOrThrow({ where: { id: o.bank.id } });
    await Promise.all([deposits.sync(stale), deposits.sync(stale)]);
    await h.db.financialAccount.update({ where: { id: o.wallet.id }, data: { address: '0x000000000000000000000000000000000000dEaD' } });
    h.doubles.chain.incoming = [{ externalId: 'c1', asset: 'USDC', amount: dec(7), occurredAt, sender: '0xabc' }];
    await sync(o.wallet.id);
    const list = async (q = '') => (await h.call('GET', `/deposits${q}`, { as: o.auditor })).body as { externalId: string; amount: string; usdValue: string; isReturn: boolean }[];
    assert.deepEqual((await list()).map((d) => [d.externalId, d.amount, d.usdValue, d.isReturn]).sort(), [['b1', '12500.5', '12500.5', false], ['b2', '20', '20', true]], 'history before the wallet was added is left out');
    await sync(o.wallet.id);
    assert.deepEqual((await list('?from=CHAIN')).map((d) => d.externalId), ['c1']);
    assert.deepEqual((await h.call('GET', '/deposits', { as: other.auditor })).body, []);
    const day = occurredAt.toISOString().slice(0, 10);
    const file = (await h.call('GET', `/reports/deposits.csv?from=${day}&to=${day}`, { as: o.auditor })).body as string;
    assert.ok(file.includes(`'=HYPERLINK`) && file.includes('12500.5'));
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const large = (await h.call('GET', `/staff/reports/deposits.csv?from=${day}&to=${day}`, { as: staff })).body as string;
    assert.ok(large.includes('b1') && !large.includes('c1'), 'only at or above the reporting threshold');
    assert.equal((await h.call('GET', `/staff/reports/deposits.csv?from=${day}&to=${day}`, { as: o.auditor })).status, 403);
    h.doubles.banking.incoming = [];
    h.doubles.chain.incoming = [];
  });

  it('raise alerts for compliance only, once, and hold what leaves the account until cleared', async () => {
    const o = await h.fundedOrganization();
    const { DepositsService } = await import('../src/accounts/deposits.service.js');
    const deposits = h.app.get(DepositsService, { strict: false });
    const sync = async (id = o.bank.id) => deposits.sync(await h.db.financialAccount.findUniqueOrThrow({ where: { id } }));
    const day = (n: number) => new Date(Date.now() - n * 86_400_000);
    const credit = (n: number, amount: number, days: number, isReturn = false) => ({ externalId: `w${n}`, asset: 'USD', amount: dec(amount), occurredAt: day(days), isReturn });
    const alerts = () => h.db.complianceAlert.findMany({ where: { organizationId: o.org.id, depositId: { not: null } } });
    const staff = await h.user('PLATFORM_COMPLIANCE', null);

    // Four arrivals and our own returned payment are not yet a pattern.
    h.doubles.banking.incoming = [credit(1, 9000, 25), credit(2, 9100, 19), credit(3, 9200, 13), credit(4, 9300, 7), credit(5, 9400, 4, true)];
    await sync();
    assert.equal((await alerts()).length, 0);
    const { body: early } = await h.pay(o, '50');
    assert.equal((await h.approve(o.approver, early.id)).body.status, 'AUTHORIZED');
    h.doubles.banking.incoming.push(credit(6, 9500, 1));
    await sync();
    await sync();
    const [a, ...rest] = await alerts();
    assert.deepEqual([a?.rule, rest.length], ['STRUCTURING_OVER_TIME', 0]);

    // Approved before the alert: it waits, and goes out once the alert is cleared.
    await h.worker.tick();
    assert.equal((await h.db.transaction.findUniqueOrThrow({ where: { id: early.id } })).status, 'AUTHORIZED');

    const { body: t } = await h.pay(o, '100');
    assert.equal(t.status, 'COMPLIANCE_HOLD');
    const today = new Date().toISOString().slice(0, 10);
    const range = `from=${day(30).toISOString().slice(0, 10)}&to=${today}`;
    const seen = JSON.stringify([t, ...(await Promise.all(['/audit', '/deposits', '/transactions', `/reports/deposits.csv?${range}`].map(async (p) => (await h.call('GET', p, { as: o.auditor })).body)))]);
    for (const leak of ['STRUCTURING', 'INCOMING_FUNDS', 'alerts']) assert.ok(!seen.includes(leak), `leaks ${leak}`);

    const shown = (await h.call('GET', '/staff/alerts', { as: staff })).body.find((x: { id: string }) => x.id === a!.id);
    assert.deepEqual([shown.transaction, shown.deposit.externalId, shown.deposit.organization.legalName], [null, 'w6', o.org.legalName]);
    assert.ok(((await h.call('GET', `/staff/reports/deposits.csv?${range}`, { as: staff })).body as string).includes('STRUCTURING_OVER_TIME:OPEN'));

    assert.equal((await h.call('POST', `/staff/alerts/${a!.id}/decision`, { as: staff, body: { status: 'CLEARED', note: 'Invoices seen for each arrival' } })).status, 204);
    assert.equal((await h.pay(o, '100')).body.status, 'PENDING_APPROVAL');
    await h.worker.tick();
    assert.equal((await h.db.transaction.findUniqueOrThrow({ where: { id: early.id } })).status, 'SUBMITTED');

    // Moving coins between own wallets is not new money. The first read only sets the starting point.
    const mk = (address: string) => h.db.financialAccount.create({ data: { organizationId: o.org.id, kind: 'CUSTODY_WALLET', label: address, provider: 'double', externalId: address + o.org.id, network: 'ethereum', address, environment: 'sandbox', verification: 'VERIFIED', createdById: o.admin.id } });
    const [to] = [await mk('0xB1'), await mk('0xB2')];
    const arrive = (id: string, sender: string) => ({ externalId: id, asset: 'USDC', amount: dec(50_000), occurredAt: new Date(), sender });
    await sync(to.id);
    h.doubles.chain.incoming = [arrive('own', '0xb2'), arrive('outside', '0xc3')];
    await sync(to.id);
    const raised = await h.db.complianceAlert.findMany({ where: { deposit: { accountId: to.id } }, include: { deposit: true } });
    assert.deepEqual(raised.map((x) => [x.rule, x.deposit!.externalId]), [['REPORTING_THRESHOLD', 'outside']]);
    h.doubles.banking.incoming = [];
    h.doubles.chain.incoming = [];
  });
});

describe('evidence documents', () => {
  it('are encrypted, kept inside the institution, checked by content and recorded when opened', async () => {
    const [o, other, staff] = [await h.fundedOrganization(), await h.fundedOrganization(), await h.user('PLATFORM_COMPLIANCE', null)];
    const funds = await h.db.sourceOfFunds.create({ data: { organizationId: o.org.id, accountId: o.bank.id, category: 'LOAN', description: 'x', documentRef: 'd', createdById: o.admin.id } });
    const send = async (as: Actor, body: Buffer, name = 'Loan ü (1).pdf', path = `FUNDS/${funds.id}`) => {
      const r = await fetch(`${h.origin}/api/v1/documents/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${as.token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }, body: new Uint8Array(body) });
      return { status: r.status, body: await r.json() as { id: string; error: { code: string } } };
    };
    const get = (as: Actor, path: string) => fetch(`${h.origin}/api/v1${path}`, { headers: { Authorization: `Bearer ${as.token}` } });
    const pdf = Buffer.concat([Buffer.from('%PDF-1.7 secret-marker '), Buffer.from([0, 255, 128])]);

    const saved = await send(o.admin, pdf);
    assert.equal(saved.status, 201);
    const row = await h.db.document.findUniqueOrThrow({ where: { id: saved.body.id } });
    assert.ok(!Buffer.from(row.content).includes('secret-marker'), 'stored encrypted');
    for (const [who, path] of [[o.admin, '/documents/'], [staff, '/staff/documents/']] as const) {
      const r = await get(who, path + saved.body.id);
      assert.deepEqual(Buffer.from(await r.arrayBuffer()), pdf);
      assert.ok(r.headers.get('content-disposition')!.startsWith('attachment') && r.headers.get('content-disposition')!.includes('Loan%20%C3%BC%20%281%29.pdf'));
    }
    assert.equal((await get(other.admin, `/documents/${saved.body.id}`)).status, 404);
    assert.deepEqual(await (await get(other.admin, '/documents')).json(), []);
    assert.equal((await send(other.admin, pdf)).status, 404);
    for (const who of [o.auditor, o.treasurer]) assert.deepEqual([(await get(who, `/documents/${saved.body.id}`)).status, (await send(who, pdf)).status], [403, 403]);
    assert.equal((await get(o.admin, `/staff/documents/${saved.body.id}`)).status, 403);

    assert.equal((await send(o.admin, Buffer.from('<html>'))).body.error.code, 'UNSUPPORTED_FILE');
    assert.equal((await send(o.admin, Buffer.concat([pdf, Buffer.alloc(8 * 1024 * 1024)]))).body.error.code, 'FILE_TOO_LARGE');
    const opened = await h.db.auditLog.findMany({ where: { entityId: saved.body.id }, orderBy: { sequence: 'asc' } });
    assert.deepEqual(opened.map((a) => [a.action, a.organizationId]), [['document.added', o.org.id], ['document.opened', o.org.id], ['document.opened', null]]);

    const decided = await h.call('POST', `/staff/funds/${funds.id}/decision`, { as: staff, body: { decision: 'APPROVE', note: 'Loan contract checked', otp: await h.otp(staff) } });
    assert.equal(decided.status, 204);
    assert.equal((await send(o.admin, pdf)).body.error.code, 'ALREADY_REVIEWED');
  });
});

describe('idle connections', () => {
  it('stay open longer than those of a web server in front', async () => {
    const agent = new Agent({ keepAlive: true });
    const ask = () => new Promise<number>((ok, no) => { const q = get(`${h.origin}/api/v1/health/live`, { agent }, (r) => { r.resume(); r.on('end', () => ok(q.socket!.localPort!)); }).on('error', no); });
    const first = await ask();
    await new Promise((r) => setTimeout(r, 6_500)); // Node closes after 6 seconds unless told otherwise.
    assert.equal(await ask(), first);
    agent.destroy();
  });
});

describe('monitoring', () => {
  it('serves counts to the holder of the token, and every alert rule uses a metric that exists', async () => {
    const read = (auth?: string) => fetch(`${h.origin}/api/v1/metrics`, { headers: auth ? { Authorization: auth } : {} });
    assert.deepEqual([(await read()).status, (await read('Bearer wrong')).status], [401, 401]);
    const o = await h.fundedOrganization();
    const { body: t } = await h.pay(o, '5');
    await h.call('GET', `/transactions/${t.id}`, { as: o.auditor });
    const text = await (await read(`Bearer ${TOKEN}`)).text();
    assert.match(text, /treasury_transactions\{status="PENDING_APPROVAL"\} [1-9]/);
    assert.match(text, /route="\/api\/v1\/transactions\/:id"/);
    assert.ok(!text.includes(t.id) && !text.includes(o.org.legalName));
    const rules = readFileSync('../../infra/prometheus/alerts.yml', 'utf8');
    const used = new Set(rules.match(/treasury_\w+/g));
    assert.ok(used.size >= 6);
    for (const name of used) assert.ok(text.includes(name), name);
  });

  it('emails when a problem starts and when it ends, once, whichever server notices', async () => {
    const alerts = h.app.get(AlertsService, { strict: false });
    const second = await h.serve();
    const ops = (s: string) => mail.mails.filter((m) => m.to === OPS && m.subject.includes(s)).length;
    try {
      await h.db.heartbeat.upsert({ where: { name: 'worker' }, create: { name: 'worker', at: new Date(Date.now() - 600_000) }, update: { at: new Date(Date.now() - 600_000) } });
      mail.refuse = true;
      await alerts.check();
      assert.equal(ops('worker silent'), 0);
      mail.refuse = false;
      await Promise.all([alerts.check(), second.app.get(AlertsService, { strict: false }).check()]);
      await alerts.check();
      assert.equal(ops('Problem: worker silent'), 1);
      assert.equal(ops('Audit log'), 1);
      assert.match(mail.mails.find((m) => m.subject.includes('Audit log'))!.text, /last hash:\s+[0-9a-f]{64}/);
      await h.worker.tick();
      await alerts.check();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(ops('Resolved: worker silent'), 1);
    } finally {
      await second.app.close();
    }
  });
});
