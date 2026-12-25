// Several API servers sharing one Redis. The parts that need one run with TEST_REDIS_URL, a Redis this test may write to.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo, connect, createServer } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { io } from 'socket.io-client';
import { type Harness, start } from './harness.js';

const redis = process.env.TEST_REDIS_URL;
describe('several API servers', { skip: !redis && 'TEST_REDIS_URL is not set' }, () => {
  let h: Harness;
  let two: Awaited<ReturnType<Harness['serve']>>;
  before(async () => { h = await start('redis', redis); two = await h.serve(); });
  after(async () => { await two.app.close(); await h.stop(); });

  it('delivers an event to a client connected to the other server', async () => {
    const o = await h.fundedOrganization();
    const socket = io(two.origin, { path: '/ws', transports: ['websocket'], auth: { token: o.auditor.token }, reconnection: false });
    await new Promise<void>((r) => socket.once('ready', () => r()));
    const event = new Promise<{ status: string }>((r) => socket.once('transaction', r));
    await h.pay(o, '5');
    assert.equal((await event).status, 'PENDING_APPROVAL');
    socket.close();
  });

  it('counts login attempts across servers', async () => {
    const attempt = async (origin: string) => (await fetch(`${origin}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': client }, body: JSON.stringify({ email: 'nobody@example.test', password: 'x' }) })).status;
    const client = `10.${[...randomBytes(3)].join('.')}`;
    const seen: number[] = [];
    for (let i = 0; i < 12; i++) seen.push(await attempt(i % 2 ? h.origin : two.origin));
    assert.deepEqual(seen, [...Array<number>(10).fill(401), 429, 429]);
  });
});

describe('Redis outage', () => {
  it('refuses requests clearly, stays alive, and recovers without a restart', async () => {
    const holder = createServer().listen(0, '127.0.0.1');
    await once(holder, 'listening');
    const { port } = holder.address() as AddressInfo;
    holder.close();
    const h = await start('outage', `redis://127.0.0.1:${port}`);
    try {
      assert.equal((await h.call('GET', '/health/live')).status, 200);
      for (const r of [await h.call('GET', '/health/ready'), await h.call('POST', '/auth/login', { body: { email: 'a@example.test', password: 'x' } })]) assert.deepEqual([r.status, r.body.error.code], [503, 'UNAVAILABLE']);
      if (!redis) return;
      // A plain relay to the real Redis appears on the dead port: Redis is back.
      const target = new URL(redis);
      const relay = createServer((c) => { const s = connect(Number(target.port), target.hostname); c.pipe(s).pipe(c); c.on('error', () => s.destroy()); s.on('error', () => c.destroy()); }).listen(port, '127.0.0.1');
      let status = 0;
      for (let i = 0; i < 40 && status !== 200; i++) { status = (await h.call('GET', '/health/ready')).status; await new Promise((r) => setTimeout(r, 100)); }
      relay.close();
      assert.equal(status, 200);
    } finally {
      await h.stop();
    }
  });
});
