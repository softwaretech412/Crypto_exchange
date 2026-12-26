import { Global, type INestApplicationContext, Module } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { type OnGatewayConnection, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Redis } from 'ioredis';
import type { Server, ServerOptions, Socket } from 'socket.io';
import { AuthModule } from '../auth/auth.module.js';
import { AuthService } from '../auth/auth.service.js';
import { connectRedis } from '../common/redis.js';
import type { Env } from '../config/env.js';

/** Tells clients that something changed. Clients then read it through the API, so access rules live in one place. */
@WebSocketGateway({ path: '/ws' })
export class RealtimeGateway implements OnGatewayConnection {
  @WebSocketServer() private server: Server;
  constructor(private readonly auth: AuthService) {}

  async handleConnection(socket: Socket) {
    try {
      const p = await this.auth.authenticate(String((socket.handshake.auth as { token?: string }).token ?? ''));
      if (!p.mfa || p.isClient) throw new Error('A signed-in person is required');
      await socket.join(p.organizationId ? `org:${p.organizationId}` : 'staff');
      // Reconnecting repeats the session check, so a revoked session cannot listen for long.
      setTimeout(() => socket.disconnect(true), 10 * 60_000).unref();
      socket.emit('ready');
    } catch {
      socket.disconnect(true);
    }
  }

  depositArrived(organizationId: string) {
    this.server?.to(`org:${organizationId}`).emit('deposit');
  }
  transactionChanged(organizationId: string, id: string, status: string) {
    this.server?.to(`org:${organizationId}`).to('staff').emit('transaction', { id, status });
  }
}

/** Socket.IO bound to our origin, with Redis fan-out when several API instances run. */
export class SocketAdapter extends IoAdapter {
  private readonly redis: Redis[] = [];
  constructor(app: INestApplicationContext, private readonly env: Env) { super(app); }
  override createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, { ...options, cors: { origin: this.env.WEB_ORIGIN } } as ServerOptions) as Server;
    if (this.env.REDIS_URL) {
      // Waits through an outage of any length; giving up would end the process.
      const [pub, sub] = [connectRedis(this.env.REDIS_URL, { maxRetriesPerRequest: null }), connectRedis(this.env.REDIS_URL, { maxRetriesPerRequest: null })];
      this.redis.push(pub, sub);
      server.adapter(createAdapter(pub, sub));
    }
    return server;
  }
  override async dispose() {
    await super.dispose();
    for (const r of this.redis) r.disconnect();
  }
}

@Global()
@Module({ imports: [AuthModule], providers: [RealtimeGateway], exports: [RealtimeGateway] })
export class RealtimeModule {}
