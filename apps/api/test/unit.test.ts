import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { base32, canonicalJson, decrypt, encrypt, matchTotp, sha256, totp, unbase32 } from '../src/common/crypto.js';
import { ProviderError } from '../src/common/errors.js';
import { requestJson } from '../src/common/http.js';
import { toWire } from '../src/common/serialize.js';
import { evaluate, evaluateDeposit, type EvaluationInput } from '../src/compliance/engine.js';
import { type Env, loadEnv } from '../src/config/env.js';
import { BitcoinAdapter, EvmAdapter, SolanaAdapter } from '../src/integrations/chains/chain.adapters.js';
import { FireblocksAdapter } from '../src/integrations/fireblocks/fireblocks.adapter.js';
import { fromLocal, ModernTreasuryAdapter } from '../src/integrations/modern-treasury/modern-treasury.adapter.js';
import { isValidAddress, normalizeAddress } from '../src/integrations/networks.js';
import { OpenSanctionsAdapter } from '../src/integrations/opensanctions/opensanctions.adapter.js';
import { csv } from '../src/reports/reports.controller.js';
import { canMove, TRANSITIONS } from '../src/transactions/lifecycle.js';
import { dec } from './doubles.js';

const base = { APP_ENV: 'sandbox', WEB_ORIGIN: 'http://localhost:3000', DATABASE_URL: 'x', JWT_SECRET: 'x'.repeat(40), MASTER_KEY: randomBytes(32).toString('base64') };

describe('crypto', () => {
  it('matches the RFC 6238 test vectors', () => {
    const secret = base32(Buffer.from('12345678901234567890'));
    assert.equal(unbase32(secret).toString(), '12345678901234567890');
    for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) assert.equal(totp(secret, Math.floor(t / 30)), code);
    assert.equal(matchTotp(secret, '287082', 59_000 + 30_000), 1);
    assert.equal(matchTotp(secret, '287082', 59_000 + 90_000), null);
  });
  it('binds ciphertext to its record and detects changes', () => {
    const c = encrypt('secret', base.MASTER_KEY, 'user-1');
    assert.equal(decrypt(c, base.MASTER_KEY, 'user-1'), 'secret');
    assert.throws(() => decrypt(c, base.MASTER_KEY, 'user-2'));
  });
  it('hashes equal content equally', () => assert.equal(canonicalJson({ b: 1, a: [{ d: 1, c: undefined }] }), canonicalJson({ a: [{ d: 1 }], b: 1 })));
});

describe('configuration', () => {
  it('refuses unsafe production settings and never prints values', () => {
    assert.throws(() => loadEnv({ ...base, APP_ENV: 'production' }), /SMTP_URL[\s\S]*REDIS_URL[\s\S]*WEB_ORIGIN/);
    assert.throws(() => loadEnv({ ...base, JWT_SECRET: 'hunter2' }), (e: Error) => e.message.includes('JWT_SECRET') && !e.message.includes('hunter2'));
  });
});

describe('serialisation', () => {
  it('writes decimals without exponents', () => assert.deepEqual(toWire({ a: dec('0.00000001'), b: dec('1000000000000000000000'), c: 5n }), { a: '0.00000001', b: '1000000000000000000000', c: '5' }));
  it('keeps every digit of an 18-decimal balance through arithmetic', async () => {
    const wei = 2729509073937739540090n;
    const node = createServer((q, r) => {
      let b = '';
      q.on('data', (c: Buffer) => { b += c.toString(); });
      q.on('end', () => {
        const { method } = JSON.parse(b) as { method: string };
        r.end(JSON.stringify({ result: ({ eth_chainId: '0xaa36a7', eth_blockNumber: '0x1', eth_getBalance: `0x${wei.toString(16)}`, eth_call: '0x0' } as Record<string, string>)[method] }));
      });
    }).listen(0);
    const [eth] = await new EvmAdapter('ethereum', `http://127.0.0.1:${(node.address() as AddressInfo).port}`, loadEnv(base)).getBalances('0x000000000000000000000000000000000000dEaD');
    node.close();
    assert.equal(eth!.total.toFixed(), '2729.50907393773954009');
    assert.equal(eth!.total.add('0.000000000000000001').toFixed(), '2729.509073937739540091');
  });
  it('neutralises spreadsheet formulas but keeps negative numbers', () => assert.equal(csv(['h'], [['=1+1'], ['-5.2'], ['a,"b"']]), `h\r\n'=1+1\r\n-5.2\r\n"a,""b"""\r\n`));
});

describe('addresses', () => {
  const cases: [string, 'sandbox' | 'production', string, boolean][] = [
    ['ethereum', 'production', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', true], ['ethereum', 'production', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD', false],
    ['bitcoin', 'production', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', true], ['bitcoin', 'production', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', false],
    ['bitcoin', 'production', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', true], ['bitcoin', 'sandbox', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', false],
    ['bitcoin', 'sandbox', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', true], ['bitcoin', 'production', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', true],
    ['solana', 'production', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', true], ['solana', 'production', 'not-an-address', false],
  ];
  for (const [n, env, a, ok] of cases) it(`${ok ? 'accepts' : 'refuses'} ${n} ${env} ${a.slice(0, 12)}`, () => assert.equal(isValidAddress(n, env, a), ok));
});

describe('address spelling', () => {
  it('has one form per wallet', () => {
    const eth = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    assert.equal(normalizeAddress('ethereum', eth.toLowerCase()), eth);
    assert.equal(normalizeAddress('bitcoin', 'TB1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KXPJZSX'), 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx');
    assert.equal(normalizeAddress('bitcoin', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'), '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'case matters in this format');
  });
});

describe('state machine', () => {
  it('cannot reach execution without passing through approval', () => {
    assert.deepEqual(Object.keys(TRANSITIONS).filter((s) => TRANSITIONS[s as keyof typeof TRANSITIONS].includes('AUTHORIZED')).sort(), ['PENDING_APPROVAL', 'SUBMITTING']);
    assert.ok(!canMove('INITIATED', 'SETTLED') && !canMove('COMPLIANCE_HOLD', 'AUTHORIZED') && !canMove('BLOCKED', 'PENDING_APPROVAL'));
  });
});

describe('compliance rules', () => {
  const now = new Date('2026-12-24T12:00:00Z');
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const clean: EvaluationInput = { now, accountVerified: true, environmentMatches: true, fundsApprovedUntil: ago(-24), spendable: 1e6, sufficient: true, usdValue: 500, counterparty: { country: 'DE', approvedAt: ago(100) }, matches: [], incomingUnderReview: false, recent: [] };
  const policy = { reportingThresholdUsd: 10_000, riskHoldScore: 60, prohibited: ['KP'], highRisk: ['RU'], patternWindowDays: 30, patternCount: 5 };
  const run = (o: Partial<EvaluationInput>) => evaluate({ ...clean, ...o }, policy);
  const of = (r: ReturnType<typeof evaluate>, c: string) => r.checks.find((x) => x.check === c)?.outcome;

  it('passes a clean transaction', () => assert.deepEqual([run({}).outcome, run({}).riskScore, run({}).alerts.length], ['PASS', 0, 0]));
  it('fails on account, environment and balance problems', () => {
    for (const o of [{ accountVerified: false }, { environmentMatches: false }, { spendable: null }, { sufficient: false }]) assert.equal(run(o).outcome, 'FAIL');
  });
  it('never treats an unperformed check as passed', () => {
    assert.equal(of(run({ matches: null }), 'SANCTIONS_PEP'), 'REVIEW');
    assert.equal(of(run({ usdValue: null }), 'VALUATION'), 'REVIEW');
    assert.equal(of(run({ fundsApprovedUntil: null }), 'SOURCE_OF_FUNDS'), 'REVIEW');
  });
  it('reports at the threshold without holding', () => {
    const r = run({ usdValue: 10_000 });
    assert.deepEqual([r.outcome, r.alerts[0]?.rule], ['PASS', 'REPORTING_THRESHOLD']);
  });
  it('separates aggregation from structuring', () => {
    const past = (...v: number[]) => v.map((usdValue) => ({ usdValue, createdAt: ago(5) }));
    assert.equal(run({ usdValue: 6000, recent: past(6000) }).alerts[0]?.rule, 'AGGREGATE_THRESHOLD');
    assert.equal(run({ usdValue: 6000, recent: past(6000) }).outcome, 'PASS');
    const s = run({ usdValue: 4000, recent: past(4000, 4000) });
    assert.deepEqual([s.outcome, s.alerts[0]?.rule], ['REVIEW', 'POSSIBLE_STRUCTURING']);
    assert.equal(run({ usdValue: 100, recent: past(100, 100) }).alerts.length, 0);
  });
  it('finds amounts just under the threshold spread over weeks', () => {
    const weekly = (usdValue: number, n: number, from = 5) => Array.from({ length: n }, (_, k) => ({ usdValue, createdAt: ago(24 * (from + k * 6)) }));
    const s = run({ usdValue: 9000, recent: weekly(9000, 4) });
    assert.deepEqual([s.outcome, s.alerts.map((a) => a.rule)], ['REVIEW', ['STRUCTURING_OVER_TIME']]);
    assert.equal(run({ usdValue: 9000, recent: weekly(9000, 3) }).outcome, 'PASS', 'too few');
    assert.equal(run({ usdValue: 900, recent: weekly(900, 4) }).outcome, 'PASS', 'ordinary small payments');
    assert.equal(run({ usdValue: 9000, recent: weekly(9000, 4, 31) }).outcome, 'PASS', 'outside the window');
    assert.equal(of(run({ usdValue: 4000, recent: weekly(4000, 2) }), 'AGGREGATION'), 'PASS', 'the daily rule still looks at one day');
  });
  it('applies the same rules to money that arrives', () => {
    const rules = (usdValue: number | null, ...past: [number, number][]) => evaluateDeposit({ usdValue, createdAt: now }, past.map(([v, h]) => ({ usdValue: v, createdAt: ago(h) })), policy).map((a) => a.rule);
    assert.deepEqual(rules(500), []);
    assert.deepEqual(rules(10_000), ['REPORTING_THRESHOLD']);
    assert.deepEqual(rules(null), ['DEPOSIT_NOT_VALUED']);
    assert.deepEqual(rules(6000, [6000, 3]), ['AGGREGATE_THRESHOLD']);
    assert.deepEqual(rules(4000, [4000, 3], [4000, 5]), ['POSSIBLE_STRUCTURING']);
    assert.deepEqual(rules(9000, [9000, 100], [9000, 200], [9000, 300], [9000, 400]), ['STRUCTURING_OVER_TIME']);
    assert.equal(of(run({ incomingUnderReview: true }), 'INCOMING_FUNDS'), 'REVIEW');
  });
  it('acts on jurisdiction, matches and velocity', () => {
    assert.equal(run({ counterparty: { country: 'KP', approvedAt: ago(100) } }).outcome, 'FAIL');
    assert.equal(run({ counterparty: { country: 'RU', approvedAt: ago(100) } }).outcome, 'REVIEW');
    assert.equal(run({ matches: [{ id: '1', name: 'x', score: 0.96, topics: ['sanction'] }] }).outcome, 'FAIL');
    assert.equal(run({ matches: [{ id: '1', name: 'x', score: 0.96, topics: ['role.pep'] }] }).outcome, 'REVIEW');
    assert.equal(run({ recent: Array.from({ length: 10 }, () => ({ usdValue: 1, createdAt: ago(0.5) })) }).outcome, 'REVIEW');
  });
  it('lets the worst result win across stages', () => assert.deepEqual([run({ fundsApprovedUntil: null, counterparty: { country: 'KP', approvedAt: ago(100) } }).outcome], ['FAIL']));
});

describe('provider adapters against a local server', () => {
  let respond: (req: IncomingMessage, body: string) => { status?: number; body: unknown; headers?: Record<string, string> };
  let last: { method?: string; url?: string; headers: IncomingMessage['headers']; body: string };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      last = { method: req.method, url: req.url, headers: req.headers, body };
      const r = respond(req, body);
      res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json', ...r.headers }).end(JSON.stringify(r.body));
    });
  }).listen(0);
  after(() => server.close());
  const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const req = { id: 'tx-1', reference: 'TRX-1', asset: 'USD', amount: dec('10.25'), sourceExternalId: '5', destination: 'ext', crossBorder: true, network: 'ethereum' };

  it('Modern Treasury: sends minor units and both duplicate guards; refuses a live key in sandbox', async () => {
    const mt = new ModernTreasuryAdapter({ ...loadEnv(base), MODERN_TREASURY_ORG_ID: 'o', MODERN_TREASURY_API_KEY: 'k' } as Env, url());
    respond = () => ({ body: { id: 'po', status: 'needs_approval', live_mode: false }, headers: { 'X-Live-Mode': 'false' } });
    assert.deepEqual(await mt.submit(req), { providerRef: 'po' });
    const sent = JSON.parse(last.body) as Record<string, unknown>;
    assert.deepEqual([sent.amount, sent.external_id, last.headers['idempotency-key'], last.headers.authorization], [1025, 'tx-1', 'tx-1', `Basic ${Buffer.from('o:k').toString('base64')}`]);
    respond = () => ({ body: [{ id: 'po', external_id: 'tx-1', status: 'sent', live_mode: false }] });
    assert.equal((await mt.lookup('tx-1'))!.state, 'PENDING', '"sent" is not settlement');
    respond = () => ({ body: [] });
    assert.equal(await mt.lookup('tx-1'), null);
    respond = (r) => (r.url!.includes('after_cursor=c2') ? { body: [{ id: 'po', external_id: 'tx-1', status: 'completed', live_mode: false }] } : { body: [], headers: { 'X-After-Cursor': 'c2' } });
    assert.equal((await mt.lookup('tx-1'))!.state, 'SETTLED', 'a blank page is not the end of the list');
    respond = () => ({ body: { id: 'a', currency: 'USD', party_name: 'x', live_mode: true } });
    await assert.rejects(mt.verifyAccount('a'), /does not match/);
  });

  it('Modern Treasury: money is back only when the return is reconciled', async () => {
    const mt = new ModernTreasuryAdapter(loadEnv(base), url());
    const order = (r: object) => () => ({ body: [{ id: 'po', external_id: 'tx-1', status: 'returned', live_mode: false, current_return: { id: 'r1', status: 'completed', amount: 125, currency: 'USD', code: 'AC01', reason: 'wrong account', ...r } }] });
    respond = order({ reconciliation_status: 'unreconciled' });
    assert.equal((await mt.lookup('tx-1'))!.returned, undefined);
    respond = order({ reconciliation_status: 'reconciled' });
    const s = (await mt.lookup('tx-1'))!;
    assert.deepEqual([s.state, s.reason, s.returned!.amount.toFixed(), s.returned!.ref], ['RETURNED', 'AC01 wrong account', '1.25', 'r1']);
  });

  it('Modern Treasury: never posts a payment with a key of the wrong or unknown mode', async () => {
    const env = { ...loadEnv(base), MODERN_TREASURY_ORG_ID: 'o', MODERN_TREASURY_API_KEY: 'k' } as Env;
    const answers: [number, Record<string, string>][] = [[200, { 'X-Live-Mode': 'true' }], [200, {}], [401, {}]];
    for (const [status, headers] of answers) {
      const seen: string[] = [];
      respond = (r) => { seen.push(`${r.method} ${r.url}`); return { status, body: {}, headers }; };
      await assert.rejects(new ModernTreasuryAdapter(env, url()).submit(req), (e) => e instanceof ProviderError && e.outcome === 'NOT_SENT');
      assert.deepEqual(seen, ['GET /ping']);
    }
  });

  it('Modern Treasury: reads report times in the bank time zone', async () => {
    const mt = new ModernTreasuryAdapter({ ...loadEnv(base), MODERN_TREASURY_TIMEZONE: 'America/New_York' } as Env, url());
    const report = (as_of_time: string | null) => () => ({ body: { id: 'r', as_of_date: '2026-12-24', as_of_time, live_mode: false, balances: [{ amount: 12345, balance_type: 'current_available', currency: 'USD' }] } });
    respond = report('23:46');
    const [b] = await mt.getBalances('a');
    assert.deepEqual([b!.asOf.toISOString(), b!.available.toFixed(2)], ['2026-12-25T04:46:00.000Z', '123.45']);
    respond = () => ({ body: { id: 'r', as_of_date: '2026-12-24', live_mode: false, balances: [{ amount: 5_000_000, balance_type: 'current_available', currency: 'USDC' }] } });
    await assert.rejects(mt.getBalances('a'), /USDC is not supported/, '5 USDC must never be read as 50,000');
    respond = report(null);
    assert.equal((await mt.getBalances('a'))[0]!.asOf.toISOString(), '2026-12-24T05:00:00.000Z');
    assert.equal(fromLocal('2026-11-01T01:30:00', 'America/New_York').toISOString(), '2026-11-01T05:30:00.000Z', 'the earlier of two');
    assert.equal(fromLocal('2026-03-08T12:00:00', 'America/New_York').toISOString(), '2026-03-08T16:00:00.000Z');
  });

  it('Modern Treasury: assigns an account once and keeps its other metadata', async () => {
    const mt = new ModernTreasuryAdapter(loadEnv(base), url());
    let metadata: Record<string, string> = { note: 'x' };
    respond = (r, body) => { if (r.method === 'PATCH') metadata = (JSON.parse(body) as { metadata: Record<string, string> }).metadata; return { body: { id: 'a', currency: 'USD', party_name: 'x', live_mode: false, metadata } }; };
    assert.equal((await mt.assign('a', 'org-1')).ownerTag, 'org-1');
    assert.deepEqual(metadata, { note: 'x', organization_id: 'org-1' });
    await assert.rejects(mt.assign('a', 'org-2'), /already belongs/);
  });

  it('Modern Treasury: the key, organization and time zone are configured together', () => {
    assert.throws(() => loadEnv({ ...base, MODERN_TREASURY_API_KEY: 'k' }), /MODERN_TREASURY_ORG_ID/);
    assert.throws(() => loadEnv({ ...base, MODERN_TREASURY_ORG_ID: 'o', MODERN_TREASURY_API_KEY: 'k', MODERN_TREASURY_TIMEZONE: 'Mars/Base' }), /time zone/);
    assert.ok(loadEnv({ ...base, MODERN_TREASURY_ORG_ID: 'o', MODERN_TREASURY_API_KEY: 'k', MODERN_TREASURY_TIMEZONE: 'Europe/Berlin' }));
  });

  it('Fireblocks: signs path and body as documented', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const file = path.join(tmpdir(), `fb-test-${process.pid}.pem`);
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const fb = new FireblocksAdapter({ ...loadEnv(base), FIREBLOCKS_API_KEY: 'key', FIREBLOCKS_BASE_URL: url(), FIREBLOCKS_SECRET_KEY_PATH: file, FIREBLOCKS_ASSET_IDS: { 'ethereum:USDC': 'USDC_T' } } as Env);
    respond = () => ({ body: { id: 'fb-1', status: 'SUBMITTED' } });
    assert.deepEqual(await fb.submit({ ...req, asset: 'USDC' }), { providerRef: 'fb-1' });
    const [head, claims, sig] = last.headers.authorization!.slice(7).split('.') as [string, string, string];
    assert.ok(createVerify('RSA-SHA256').update(`${head}.${claims}`).verify(publicKey, sig, 'base64url'));
    const c = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { uri: string; bodyHash: string; exp: number; iat: number };
    assert.deepEqual([c.uri, c.bodyHash, c.exp - c.iat <= 55], ['/v1/transactions', sha256(last.body), true]);
    respond = () => ({ body: { id: 'fb-1', status: 'CONFIRMING', txHash: '0x1' } });
    assert.equal((await fb.lookup('tx-1'))!.state, 'PENDING');
    respond = () => ({ status: 404, body: { message: 'none' } });
    assert.equal(await fb.lookup('tx-1'), null);
    await assert.rejects(fb.submit({ ...req, asset: 'ETH' }), /no asset ID/);
  });

  it('OpenSanctions: a failed sub-query is an error, not a clean result', async () => {
    const os = new OpenSanctionsAdapter('k', url());
    respond = () => ({ body: { responses: { party: { status: 200, results: [{ id: 'NK', caption: 'X', score: 0.9, match: true, properties: { topics: ['sanction'] } }, { id: 'N2', caption: 'Y', score: 0.3, match: false, properties: {} }] } } } });
    assert.equal((await os.screen({ partyType: 'COMPANY', name: 'X', country: 'DE' })).matches.length, 1);
    assert.equal(last.headers.authorization, 'ApiKey k');
    await assert.rejects(os.screen({ partyType: 'COMPANY', name: 'X', country: 'DE', address: '0x1' }), /not answered/);
  });

  it('Modern Treasury: lists posted arrivals, marks returns, and reads late days again', async () => {
    const mt = new ModernTreasuryAdapter({ ...loadEnv(base), MODERN_TREASURY_TIMEZONE: 'America/New_York' } as Env, url());
    const asked: URLSearchParams[] = [];
    const t = (id: string, over = {}) => ({ id, amount: 1050, currency: 'USD', direction: 'credit', posted: true, as_of_date: '2026-12-24', as_of_time: '12:30', as_of_timezone: null, live_mode: false, ...over });
    respond = (r) => { const q = new URL(r.url!, url()).searchParams; asked.push(q); return { body: q.has('transactable_type') ? [t('b')] : [t('a', { vendor_description: 'INVOICE 7' }), t('b'), t('pending', { posted: false })] }; };
    const since = new Date('2026-12-01T03:00:00Z'); // Still 30 November in New York.
    const { items } = await mt.listIncoming('acc', null, since);
    assert.deepEqual(items.map((i) => [i.externalId, i.amount.toFixed(2), i.isReturn, i.description, i.occurredAt.toISOString()]), [['a', '10.50', false, 'INVOICE 7', '2026-12-24T17:30:00.000Z'], ['b', '10.50', true, undefined, '2026-12-24T17:30:00.000Z']]);
    assert.deepEqual([asked[0]!.get('as_of_date_start'), asked[0]!.get('posted'), asked[0]!.get('direction')], ['2026-11-30', 'true', 'credit']);
    await mt.listIncoming('acc', '2026-12-20', since);
    assert.equal(asked.at(-1)!.get('as_of_date_start'), '2026-12-10');
    await mt.listIncoming('acc', '2026-12-05', since);
    assert.equal(asked.at(-1)!.get('as_of_date_start'), '2026-11-30', 'never before the account was connected');
    respond = () => ({ body: [t('a', { currency: 'USDC' })] });
    await assert.rejects(mt.listIncoming('acc', null, since), /not supported/);
  });

  it('EVM: lists final token arrivals in ranges and ignores imitation transfers', async () => {
    const me = '0x000000000000000000000000000000000000dEaD';
    const usdc = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
    const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
    const ranges: [number, number][] = [];
    const log = (n: number, data: string, from = '0x' + '11'.repeat(20)) => ({ address: usdc.toLowerCase(), topics: ['t', topic(from), topic(me)], data, blockNumber: `0x${n.toString(16)}`, transactionHash: `0xh${n}`, logIndex: '0x2' });
    respond = (_, body) => {
      const { method, params } = JSON.parse(body) as { method: string; params: [{ fromBlock: string; toBlock: string }] };
      if (method === 'eth_getLogs') {
        const [a, b] = [Number(params[0].fromBlock), Number(params[0].toBlock)];
        ranges.push([a, b]);
        return { body: { result: [log(1500, '0xf4240'), log(1600, '0x0'), log(1700, '0x5', me)].filter((l) => Number(l.blockNumber) >= a && Number(l.blockNumber) <= b) } };
      }
      return { body: { result: { eth_chainId: '0xaa36a7', eth_blockNumber: '0x9c4', eth_getBlockByNumber: { timestamp: '0x5f5e100' } }[method] } }; // Head is 2500.
    };
    const evm = new EvmAdapter('ethereum', url(), loadEnv(base));
    assert.deepEqual(await evm.listIncoming(me, null), { items: [], cursor: '2437' }, 'starts now, at a final block');
    const { items, cursor } = await evm.listIncoming(me, '1000');
    assert.deepEqual([ranges, cursor], [[[1001, 2000], [2001, 2437]], '2437']);
    assert.deepEqual(items.map((i) => [i.externalId, i.asset, i.amount.toFixed(), i.occurredAt.getTime()]), [['0xh1500:2', 'USDC', '1', 1e11]]);
  });

  it('Bitcoin: lists final arrivals after the last one read, without our own change', async () => {
    const tx = (txid: string, h: number, out: number, spent = 0) => ({ txid, vin: [{ prevout: spent ? { scriptpubkey_address: 'me', value: spent } : { scriptpubkey_address: 'them', value: 9e9 } }], vout: [{ scriptpubkey_address: 'me', value: out }, { scriptpubkey_address: 'them', value: 1 }], status: { block_height: h, block_time: 1000 } });
    const server = createServer((r, res) => {
      const reply: Record<string, string> = { '/block-height/0': '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043', '/blocks/tip/height': '100', '/address/me/txs/chain': JSON.stringify([tx('new', 97, 5), tx('good', 95, 70_000), tx('change', 94, 10, 50)]), '/address/me/txs/chain/change': JSON.stringify([tx('more', 93, 8), tx('old', 90, 3)]) };
      res.writeHead(reply[r.url!] ? 200 : 404).end(reply[r.url!]);
    }).listen(0);
    after(() => server.close());
    const btc = new BitcoinAdapter('bitcoin', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, loadEnv(base));
    assert.equal((await btc.listIncoming('me', null)).cursor, '95');
    const r = await btc.listIncoming('me', '90');
    assert.deepEqual([r.cursor, r.items.map((i) => [i.externalId, i.amount.toFixed(), i.sender])], ['95', [['good', '0.0007', 'them'], ['more', '0.00000008', 'them']]]);
  });

  it('Solana: lists what the wallet gained, including through its token account', async () => {
    const mint = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    const held = (amount: string) => [{ mint, owner: 'me', uiTokenAmount: { amount } }];
    const tx = (slot: number, sol: [number, number], usdc: [string, string]) => ({ slot, blockTime: 1000, transaction: { message: { accountKeys: [{ pubkey: 'payer' }, { pubkey: 'me' }] } }, meta: { err: null, preBalances: [9, sol[0]], postBalances: [9, sol[1]], preTokenBalances: held(usdc[0]), postTokenBalances: held(usdc[1]) } });
    respond = (_, body) => {
      const { method, params } = JSON.parse(body) as { method: string; params: [string] };
      const sigs: Record<string, unknown[]> = { me: [{ signature: 's3', slot: 30, err: null }, { signature: 'bad', slot: 25, err: {} }, { signature: 'old', slot: 5, err: null }], ata: [{ signature: 's2', slot: 20, err: null }] };
      const txs: Record<string, unknown> = { s3: tx(30, [1e9, 3e9], ['0', '0']), s2: tx(20, [5, 5], ['1000000', '2500000']) };
      return { body: { result: { getGenesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', getSlot: 40, getTokenAccountsByOwner: { value: [{ pubkey: 'ata' }] }, getSignaturesForAddress: sigs[params[0]], getTransaction: txs[params[0]] }[method] } };
    };
    const r = await new SolanaAdapter('solana', url(), loadEnv(base)).listIncoming('me', '10');
    assert.deepEqual([r.cursor, r.items.map((i) => [i.externalId, i.amount.toFixed()])], ['40', [['s2:USDC', '1.5'], ['s3:SOL', '2']]]);
  });

  it('EVM: verifies recipient and amount, and refuses mainnet in sandbox', async () => {
    const to = '0x000000000000000000000000000000000000dEaD';
    const contract = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
    let chainId = '0xaa36a7';
    respond = (_, body) => {
      const { method } = JSON.parse(body) as { method: string };
      const results: Record<string, unknown> = {
        eth_chainId: chainId, eth_blockNumber: '0x100', eth_getTransactionByHash: { to: contract, value: '0x0' },
        eth_getTransactionReceipt: { status: '0x1', blockNumber: '0x10', logs: [{ address: contract.toLowerCase(), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x0', `0x${to.slice(2).toLowerCase().padStart(64, '0')}`], data: '0xf4240' }] },
      };
      return { body: { jsonrpc: '2.0', id: 1, result: results[method] } };
    };
    const evm = () => new EvmAdapter('ethereum', url(), loadEnv(base));
    const good = await evm().inspectTransfer('0x1', { asset: 'USDC', amount: dec(1), to });
    assert.deepEqual([good.matches, good.final, good.success], [true, true, true]);
    assert.equal((await evm().inspectTransfer('0x1', { asset: 'USDC', amount: dec(2), to })).matches, false);
    assert.equal((await evm().inspectTransfer('0x1', { asset: 'USDC', amount: dec(1), to: contract })).matches, false);
    chainId = '0x1';
    await assert.rejects(evm().status(), /not allowed in sandbox/);
  });

  it('Bitcoin: counts confirmations, amount and recipient, and refuses mainnet in sandbox', async () => {
    let genesis = '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043';
    let status: object = { confirmed: true, block_height: 95 };
    const server = createServer((r, res) => {
      const vout = [{ scriptpubkey_address: 'payee', value: 150_000 }, { scriptpubkey_address: 'change', value: 9 }, { scriptpubkey_address: 'payee', value: 50_000 }];
      const reply: Record<string, string> = { '/block-height/0': genesis, '/blocks/tip/height': '100', '/tx/t1': JSON.stringify({ vout, status }) };
      res.writeHead(reply[r.url!] ? 200 : 404).end(reply[r.url!] ?? 'Transaction not found');
    }).listen(0);
    after(() => server.close());
    const btc = () => new BitcoinAdapter('bitcoin', `http://127.0.0.1:${(server.address() as AddressInfo).port}`, loadEnv(base));
    const look = (amount: string, to = 'payee', hash = 't1') => btc().inspectTransfer(hash, { asset: 'BTC', amount: dec(amount), to });
    const good = await look('0.002');
    assert.deepEqual([good.matches, good.confirmations, good.final], [true, 6, true]);
    assert.equal((await look('0.0015')).matches, false, 'outputs to the same address add up');
    assert.equal((await look('0.002', 'change')).matches, false);
    assert.equal((await look('0.002', 'payee', 'missing')).found, false);
    status = { confirmed: true, block_height: 96 };
    assert.equal((await look('0.002')).final, false, 'five confirmations are not enough');
    status = { confirmed: false };
    assert.deepEqual([(await look('0.002')).success, (await look('0.002')).final], [false, false]);
    genesis = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
    await assert.rejects(btc().status(), /not allowed in sandbox/);
  });

  it('Solana: verifies what the recipient gained, for SOL and tokens, and refuses mainnet in sandbox', async () => {
    const mint = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    let genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
    let err: unknown = null;
    const held = (owner: string, amount: string, of = mint) => ({ mint: of, owner, uiTokenAmount: { amount } });
    respond = (_, body) => {
      const { method, params } = JSON.parse(body) as { method: string; params: string[] };
      if (method === 'getGenesisHash') return { body: { result: genesis } };
      if (params[0] !== 'sig') return { body: { result: null } };
      return { body: { result: { slot: 7, transaction: { message: { accountKeys: [{ pubkey: 'payer' }, { pubkey: 'payee' }] } }, meta: { err, preBalances: [5e9, 1e9], postBalances: [3e9, 3e9], preTokenBalances: [held('payee', '1000000')], postTokenBalances: [held('payee', '3500000'), held('payee', '9000000', 'another-mint')] } } } };
    };
    const look = (asset: string, amount: string, to = 'payee', sig = 'sig') => new SolanaAdapter('solana', url(), loadEnv(base)).inspectTransfer(sig, { asset, amount: dec(amount), to });
    assert.equal((await look('SOL', '2')).matches, true);
    assert.equal((await look('SOL', '3')).matches, false);
    assert.equal((await look('SOL', '2', 'stranger')).matches, false);
    assert.equal((await look('USDC', '2.5')).matches, true, 'a different token does not count');
    assert.equal((await look('USDC', '3.5')).matches, false);
    assert.equal((await look('SOL', '2', 'payee', 'missing')).found, false);
    err = { InstructionError: [0, 'Custom'] };
    assert.equal((await look('SOL', '2')).success, false);
    genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
    await assert.rejects(look('SOL', '2'), /not allowed in sandbox/);
  });

  it('classifies failures by what is known about their effect', async () => {
    const outcome = async (p: Promise<unknown>) => p.then(() => 'ok', (e: ProviderError) => e.outcome);
    for (const [status, want] of [[422, 'REJECTED'], [429, 'NOT_SENT'], [500, 'UNKNOWN'], [409, 'UNKNOWN']] as const) {
      respond = () => ({ status, body: {} });
      assert.equal(await outcome(requestJson('p', url())), want);
    }
    const closed = createServer().listen(0);
    const { port } = closed.address() as AddressInfo;
    await new Promise((r) => closed.close(r));
    assert.equal(await outcome(requestJson('p', `http://127.0.0.1:${port}`)), 'NOT_SENT');
  });
});
