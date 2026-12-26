import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { io } from 'socket.io-client';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { AuthService } from '../src/auth/auth.service.js';
import { totp } from '../src/common/crypto.js';
import { type Harness, PASSWORD, start } from './harness.js';

let h: Harness;
before(async () => { h = await start('access'); });
after(() => h.stop());
const cookieOf = (r: { headers: Headers }) => r.headers.get('set-cookie')!.split(';')[0]!;

describe('authentication', () => {
  it('registers, enforces MFA enrolment, then signs in with a code', async () => {
    const adminEmail = 'New.Admin@example.test';
    const body = { legalName: 'Northwind Treasury Ltd', registrationNumber: 'NW-1', country: 'GB', adminName: 'Ada Admin', adminEmail, password: PASSWORD };
    assert.equal((await h.call('POST', '/organizations/register', { body })).status, 201);
    const first = await h.call('POST', '/auth/login', { body: { email: adminEmail, password: PASSWORD } });
    assert.equal(first.body.mfaEnrolled, false);
    const token = first.body.accessToken as string;
    assert.equal((await h.call('GET', '/organizations/me', { token })).body.error.code, 'MFA_ENROLMENT_REQUIRED');
    const { body: setup } = await h.call('POST', '/auth/mfa/setup', { token });
    assert.equal((await h.call('POST', '/auth/mfa/enable', { token, body: { otp: totp(setup.secret) } })).body.mfaEnrolled, true);
    assert.equal((await h.call('GET', '/organizations/me', { token })).body.status, 'DRAFT');
    assert.equal((await h.call('POST', '/auth/login', { body: { email: adminEmail, password: PASSWORD } })).body.error.code, 'MFA_REQUIRED');
    assert.equal((await h.call('POST', '/auth/login', { body: { email: adminEmail, password: PASSWORD, otp: totp(setup.secret) } })).status, 401, 'a used code is refused');
    const stored = await h.db.user.findUniqueOrThrow({ where: { email: adminEmail.toLowerCase() } });
    assert.ok(!stored.mfaSecretEnc!.includes(setup.secret));
  });

  it('rotates refresh tokens and kills the session when an old one is replayed', async () => {
    const { treasurer } = await h.organization();
    const login = await h.call('POST', '/auth/login', { body: { email: treasurer.email, password: PASSWORD, otp: await h.otp(treasurer) } });
    assert.match(login.headers.get('set-cookie')!, /HttpOnly.*SameSite=Strict/i);
    const old = cookieOf(login);
    const next = await h.call('POST', '/auth/refresh', { headers: { cookie: old } });
    assert.equal(next.status, 200);
    assert.equal((await h.call('POST', '/auth/refresh', { headers: { cookie: old } })).status, 409, 'an immediate race is tolerated');
    await h.db.session.updateMany({ where: { userId: treasurer.id }, data: { lastUsedAt: new Date(Date.now() - 60_000) } });
    assert.equal((await h.call('POST', '/auth/refresh', { headers: { cookie: old } })).status, 401);
    assert.equal((await h.call('POST', '/auth/refresh', { headers: { cookie: cookieOf(next) } })).status, 401, 'the whole session is revoked');
    assert.equal((await h.call('GET', '/auth/me', { token: next.body.accessToken })).status, 401);
  });

  it('locks after repeated failures', async () => {
    const { auditor } = await h.organization();
    for (let i = 0; i < 5; i++) assert.equal((await h.call('POST', '/auth/login', { body: { email: auditor.email, password: 'wrong' } })).status, 401);
    const u = await h.db.user.findUniqueOrThrow({ where: { id: auditor.id } });
    assert.ok(u.lockedUntil! > new Date());
  });

  it('limits login attempts per client', async () => {
    let limited = false;
    for (let i = 0; i < 12 && !limited; i++) limited = (await h.call('POST', '/auth/login', { body: { email: 'nobody@example.test', password: 'x' } })).status === 429;
    assert.ok(limited);
  });
});

describe('authorization', () => {
  it('requires a token everywhere except the public routes', async () => {
    const { paths } = (await (await fetch(`${h.origin}/api/docs-json`)).json()) as { paths: Record<string, Record<string, unknown>> };
    const open = ['/auth/login', '/auth/refresh', '/auth/invite/accept', '/auth/recover', '/organizations/register', '/oauth/token', '/auth/sso/start', '/health/live', '/health/ready'];
    let checked = 0;
    for (const [path, methods] of Object.entries(paths)) for (const method of Object.keys(methods)) {
      const p = path.replace('/api/v1', '');
      if (open.includes(p)) continue;
      const r = await h.call(method.toUpperCase(), p.replace('{id}', randomUUID()), ['post', 'put'].includes(method) ? { body: {} } : {});
      assert.equal(r.status, 401, `${method} ${p}`);
      checked++;
    }
    assert.ok(checked > 40, `only ${checked} routes`);
  });

  it('keeps institutions apart', async () => {
    const [a, b] = await Promise.all([h.fundedOrganization(), h.fundedOrganization()]);
    const { body: t } = await h.pay(a, '50');
    assert.equal((await h.call('GET', `/transactions/${t.id}`, { as: b.auditor })).status, 404);
    assert.equal((await h.approve(b.approver, t.id)).status, 404);
    assert.equal((await h.call('POST', `/accounts/${a.bank.id}/refresh`, { as: b.treasurer })).status, 404);
    assert.equal((await h.pay(b, '50', { sourceAccountId: a.bank.id })).status, 404);
    assert.equal((await h.pay(b, '50', { counterpartyId: a.payee.id })).status, 404);
    assert.equal((await h.call('GET', '/transactions', { as: b.auditor })).body.items.length, 0);
    const audit = (await h.call('GET', '/audit', { as: b.auditor })).body as { organizationId: string }[];
    assert.ok(audit.every((r) => r.organizationId === b.org.id));
  });

  it('enforces roles and separation of duties', async () => {
    const o = await h.fundedOrganization();
    for (const who of [o.admin, o.approver, o.auditor]) assert.equal((await h.pay(o, '5', {}, randomUUID(), who)).status, 403);
    const { body: t } = await h.pay(o, '5');
    assert.equal((await h.approve(o.treasurer, t.id)).status, 403);
    assert.equal((await h.call('POST', `/transactions/${t.id}/approve`, { as: o.approver, body: { otp: '000000' } })).body.error.code, 'INVALID_OTP');
    // Even with the permission, the initiator is refused.
    await h.db.user.update({ where: { id: o.treasurer.id }, data: { role: 'APPROVER' } });
    assert.equal((await h.approve(o.treasurer, t.id)).body.error.code, 'SEPARATION_OF_DUTIES');
    for (const path of ['/staff/organizations', '/staff/alerts', '/staff/transactions']) assert.equal((await h.call('GET', path, { as: o.admin })).status, 403);
  });

  it('revokes access at once when a member is disabled', async () => {
    const o = await h.organization();
    assert.equal((await h.call('DELETE', `/organizations/me/members/${o.treasurer.id}`, { as: o.admin })).status, 204);
    assert.equal((await h.call('GET', '/transactions', { as: o.treasurer })).status, 401);
  });
});

describe('account recovery', () => {
  type Actor = Awaited<ReturnType<Harness['user']>>;
  const ask = async (staff: Actor, email: string) => h.call('POST', '/staff/recovery', { as: staff, body: { email, otp: await h.otp(staff), note: 'Called back on the number on file' } });
  /** One officer asks and a second one approves. */
  const issue = async (staff: Actor, email: string) => {
    const r = await ask(staff, email);
    if (r.status !== 201) return r;
    const second = await h.user('PLATFORM_COMPLIANCE', null);
    return h.call('POST', `/staff/access-requests/${r.body.id}/decision`, { as: second, body: { decision: 'APPROVE', otp: await h.otp(second), note: 'Heard the call-back recording' } });
  };
  const NEW = 'a completely new passphrase';
  /** Recovers the user, enrols a new authenticator and returns their new identity. */
  async function recovered(who: Awaited<ReturnType<Harness['user']>>, recoveryToken: string) {
    assert.equal((await h.call('POST', '/auth/recover', { body: { token: recoveryToken, password: NEW } })).status, 204);
    const { id: sid } = await h.db.session.create({ data: { userId: who.id, refreshHash: randomUUID(), mfaVerified: false, expiresAt: new Date(Date.now() + 3_600_000) } });
    const { JwtService } = await import('@nestjs/jwt');
    const token = h.app.get(JwtService, { strict: false }).sign({ sub: who.id, sid });
    const { body: setup } = await h.call('POST', '/auth/mfa/setup', { token });
    assert.equal((await h.call('POST', '/auth/mfa/enable', { token, body: { otp: totp(setup.secret) } })).status, 200);
    return { ...who, token, secret: setup.secret as string };
  }

  it('replaces password and authenticator once, and ends every session', async () => {
    const o = await h.organization();
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const first = (await issue(staff, o.approver.email)).body;
    assert.equal(first.institution, o.org.legalName);
    assert.equal((await h.call('GET', '/transactions', { as: o.approver })).status, 200, 'issuing a link changes nothing yet');
    const { recoveryToken } = (await issue(staff, o.approver.email)).body;
    const use = (token: string) => h.call('POST', '/auth/recover', { body: { token, password: NEW } });
    assert.equal((await use(first.recoveryToken)).body.error.code, 'INVALID_RECOVERY', 'a newer link replaces it');
    assert.deepEqual((await Promise.all([use(recoveryToken), use(recoveryToken)])).map((r) => r.status).sort(), [204, 422]);
    assert.equal((await h.call('GET', '/transactions', { as: o.approver })).status, 401);
    const u = await h.db.user.findUniqueOrThrow({ where: { id: o.approver.id } });
    assert.deepEqual([u.mfaSecretEnc, u.mfaEnabledAt, u.recoveryTokenHash], [null, null, null]);
    assert.notEqual(u.recoveredAt, null);
  });

  it('can only read for a day afterwards, whatever the role', async () => {
    const o = await h.fundedOrganization();
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const { body: t } = await h.pay(o, '5');
    const back: Record<string, Awaited<ReturnType<typeof recovered>>> = {};
    for (const k of ['admin', 'treasurer', 'approver'] as const) back[k] = await recovered(o[k], (await issue(staff, o[k].email)).body.recoveryToken);
    assert.equal((await h.call('GET', `/transactions/${t.id}`, { as: back.approver })).status, 200);
    const held = [await h.approve(back.approver!, t.id), await h.pay(o, '5', {}, randomUUID(), back.treasurer), await h.call('POST', '/organizations/me/members', { as: back.admin, body: { fullName: 'Fake Approver', email: `${randomUUID()}@example.test`, role: 'APPROVER' } })];
    assert.deepEqual(held.map((r) => r.body.error?.code), ['RECOVERY_HOLD', 'RECOVERY_HOLD', 'RECOVERY_HOLD']);
    await h.db.user.update({ where: { id: o.approver.id }, data: { recoveredAt: new Date(Date.now() - 25 * 3_600_000) } });
    assert.equal((await h.approve(back.approver!, t.id)).body.status, 'AUTHORIZED');
  });

  it('is visible to the institution, without the staff rationale', async () => {
    const o = await h.organization();
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    await issue(staff, o.approver.email);
    assert.deepEqual((await h.call('GET', '/auth/me', { as: o.treasurer })).body.recoveries.map((r: { id: string }) => r.id), [o.approver.id]);
    const audit = JSON.stringify((await h.call('GET', '/audit', { as: o.auditor })).body);
    assert.ok(audit.includes('auth.recovery_issued') && !audit.includes('number on file'));
    assert.ok((await h.db.auditLog.findMany({ where: { entityId: o.approver.id, organizationId: null } })).some((a) => JSON.stringify(a.data).includes('number on file')));
  });

  it('refuses the wrong issuer, the wrong target and stale links', async () => {
    const o = await h.organization();
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    assert.equal((await issue(o.admin, o.approver.email)).status, 403, 'an administrator cannot take over an approver');
    assert.equal((await issue(await h.user('PLATFORM_ADMIN', null), o.approver.email)).status, 403);
    assert.equal((await issue(staff, staff.email)).status, 403);
    assert.equal((await issue(staff, 'nobody@example.test')).status, 404);
    const link = async () => (await issue(staff, o.approver.email)).body.recoveryToken as string;
    const refused = async (token: string) => assert.equal((await h.call('POST', '/auth/recover', { body: { token, password: NEW } })).body.error.code, 'INVALID_RECOVERY');
    const old = await link();
    await h.db.user.update({ where: { id: o.approver.id }, data: { recoveryExpiresAt: new Date(Date.now() - 1000) } });
    await refused(old);
    const unneeded = await link();
    // Signing in normally shows the link was not needed. Called directly because an earlier test used up the login rate limit.
    await h.app.get(AuthService, { strict: false }).login(o.approver.email, PASSWORD, await h.otp(o.approver), {});
    await refused(unneeded);
    const off = await link();
    await h.call('DELETE', `/organizations/me/members/${o.approver.id}`, { as: o.admin });
    await refused(off);
    assert.equal((await issue(staff, o.approver.email)).body.error.code, 'NOT_ACTIVE');
  });
});

describe('onboarding and accounts', () => {
  it('takes an institution through review, and blocks money movement until approved', async () => {
    const o = await h.fundedOrganization();
    await h.db.organization.update({ where: { id: o.org.id }, data: { status: 'DRAFT' } });
    assert.equal((await h.pay(o, '5')).body.error.code, 'ORGANIZATION_NOT_APPROVED');
    assert.equal((await h.call('POST', '/organizations/me/submit', { as: o.admin })).status, 422);
    assert.equal((await h.call('POST', '/organizations/me/owners', { as: o.admin, body: { fullName: 'Olga Owner', birthDate: '1970-01-01', nationality: 'DE', ownershipPercent: 60, isController: true, documentRef: 'DOC-1' } })).status, 201);
    const mine = await h.call('POST', '/organizations/me/submit', { as: o.admin });
    assert.equal(mine.body.status, 'PENDING_REVIEW');
    assert.equal(mine.body.owners[0].screening, undefined);
    const staff = await h.user('PLATFORM_COMPLIANCE', null);
    const decide = async (decision: string) => h.call('POST', `/staff/organizations/${o.org.id}/decision`, { as: staff, body: { otp: await h.otp(staff), decision, note: 'Documents checked in full' } });
    assert.equal((await decide('APPROVED')).status, 204);
    assert.equal((await h.pay(o, '5')).body.status, 'PENDING_APPROVAL');
    assert.equal((await decide('SUSPENDED')).status, 204);
    assert.equal((await h.pay(o, '5')).status, 409);
  });

  it('connects a provider account only if the provider assigns it to the institution', async () => {
    const o = await h.organization();
    h.doubles.banking.owner = randomUUID();
    assert.equal((await h.call('POST', '/accounts/bank', { as: o.treasurer, body: { label: 'Main', externalId: 'acc-1' } })).body.error.code, 'ACCOUNT_NOT_OWNED');
    h.doubles.banking.owner = o.org.id;
    const ok = await h.call('POST', '/accounts/bank', { as: o.treasurer, body: { label: 'Main', externalId: 'acc-1' } });
    assert.equal(ok.body.verification, 'VERIFIED');
    assert.equal(ok.body.balances[0].source, 'bank_double');
  });

  it('refuses invented balances: no endpoint accepts one', async () => {
    const o = await h.organization();
    const r = await h.call('POST', '/accounts/bank', { as: o.treasurer, body: { label: 'Main', externalId: 'acc-2', balance: '5000000' } });
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  });

  it('proves wallet ownership by signature', async () => {
    const o = await h.organization();
    const key = privateKeyToAccount(generatePrivateKey());
    assert.equal((await h.call('POST', '/accounts/watch', { as: o.treasurer, body: { label: 'Cold', network: 'ethereum', address: '0x123' } })).body.error.code, 'INVALID_ADDRESS');
    const { body: w } = await h.call('POST', '/accounts/watch', { as: o.treasurer, body: { label: 'Cold', network: 'ethereum', address: key.address } });
    assert.equal(w.verification, 'PENDING');
    const message = (await h.call('GET', '/accounts?kind=WATCH_WALLET', { as: o.treasurer })).body[0].ownershipMessage as string;
    const forged = await privateKeyToAccount(generatePrivateKey()).signMessage({ message });
    assert.equal((await h.call('POST', `/accounts/${w.id}/ownership`, { as: o.treasurer, body: { signature: forged } })).body.error.code, 'INVALID_SIGNATURE');
    assert.equal((await h.call('POST', `/accounts/${w.id}/ownership`, { as: o.treasurer, body: { signature: await key.signMessage({ message }) } })).body.verification, 'VERIFIED');
  });

  it('counts a wallet once, however it is added or written', async () => {
    const o = await h.fundedOrganization();
    const key = privateKeyToAccount(generatePrivateKey());
    const watch = (address: string) => h.call('POST', '/accounts/watch', { as: o.treasurer, body: { label: 'Cold', network: 'ethereum', address } });
    const total = async () => (await h.call('GET', '/treasury/overview', { as: o.treasurer })).body.byAsset.find((a: { asset: string }) => a.asset === 'ETH')?.total;
    const { body: w } = await watch(key.address.toLowerCase());
    assert.equal(w.address, key.address);
    assert.equal((await watch(key.address)).body.error.code, 'ALREADY_EXISTS');
    const { ownershipMessage: message } = (await h.call('GET', '/accounts?kind=WATCH_WALLET', { as: o.treasurer })).body[0];
    assert.equal((await h.call('POST', `/accounts/${w.id}/ownership`, { as: o.treasurer, body: { signature: await key.signMessage({ message }) } })).status, 201);
    assert.equal(await total(), '5');
    await h.db.financialAccount.update({ where: { id: o.wallet.id }, data: { address: key.address.toLowerCase() } }); // Its vault is connected later.
    assert.equal(await total(), undefined);
  });

  it('explains a wrong entry in words, not field names', async () => {
    const o = await h.organization();
    const r = await h.call('POST', '/accounts/bank', { as: o.treasurer, body: { label: 'x', externalId: 'acc' } });
    assert.equal(r.body.error.message, 'Label needs at least 2 characters');
  });

  it('refuses conversions and redemptions while no provider is connected', async () => {
    const o = await h.fundedOrganization();
    for (const kind of ['CONVERSION', 'INVESTMENT_REDEMPTION']) {
      const r = await h.pay(o, '5', { kind, counterpartyId: undefined, destinationAccountId: o.wallet.id, targetAsset: 'USDC' });
      assert.equal(r.body.error.code, 'INTEGRATION_NOT_CONFIGURED');
    }
  });

  it('needs a second person to approve a counterparty', async () => {
    const o = await h.organization();
    const { body: c } = await h.call('POST', '/counterparties', { as: o.treasurer, body: { kind: 'CRYPTO', partyType: 'COMPANY', name: 'Acme', country: 'DE', network: 'ethereum', address: '0x000000000000000000000000000000000000dEaD' } });
    assert.equal(c.status, 'PENDING');
    assert.equal((await h.call('POST', `/counterparties/${c.id}/review`, { as: o.approver, body: { approve: true, otp: await h.otp(o.approver) } })).body.status, 'APPROVED');
  });
});

describe('realtime', () => {
  const connect = (token: string) => new Promise<{ ok: boolean; socket: ReturnType<typeof io> }>((resolve) => {
    const socket = io(h.origin, { path: '/ws', transports: ['websocket'], auth: { token }, reconnection: false });
    socket.once('ready', () => resolve({ ok: true, socket }));
    socket.once('disconnect', () => resolve({ ok: false, socket }));
  });
  it('rejects strangers and reaches only the right institution', async () => {
    assert.equal((await connect('nope')).ok, false);
    const [a, b] = await Promise.all([h.fundedOrganization(), h.fundedOrganization()]);
    const [sa, sb] = await Promise.all([connect(a.auditor.token), connect(b.auditor.token)]);
    let leaked = false;
    sb.socket.on('transaction', () => { leaked = true; });
    const event = new Promise<{ status: string }>((r) => sa.socket.once('transaction', r));
    await h.pay(a, '5');
    assert.equal((await event).status, 'PENDING_APPROVAL');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(leaked, false);
    sa.socket.close();
    sb.socket.close();
  });
});
