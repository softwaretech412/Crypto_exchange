import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { SkipThrottle, ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import { AccessModule } from './access/access.module.js';
import { ClientsModule } from './access/clients.module.js';
import { AccountsModule } from './accounts/accounts.controller.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AuthGuard, Public } from './auth/guard.js';
import { SsoModule } from './auth/sso.module.js';
import { ErrorFilter } from './common/errors.js';
import { RedisThrottlerStorage } from './common/redis-throttler.js';
import { WireInterceptor } from './common/serialize.js';
import { ComplianceModule } from './compliance/compliance.module.js';
import { ConfigModule } from './config/config.module.js';
import { ENV, type Env } from './config/env.js';
import { CounterpartiesModule } from './counterparties/counterparties.controller.js';
import { DatabaseModule, PrismaService } from './database/prisma.service.js';
import { DocumentsModule } from './documents/documents.module.js';
import { IntegrationsModule } from './integrations/registry.js';
import { MailModule } from './mail/mailer.service.js';
import { OpsModule } from './ops/ops.module.js';
import { OrganizationsModule } from './organizations/organizations.controller.js';
import { RealtimeModule } from './realtime/realtime.gateway.js';
import { ReportsModule } from './reports/reports.controller.js';
import { TransactionsModule } from './transactions/transactions.module.js';
import { TreasuryModule } from './treasury/treasury.controller.js';

@Controller('health')
export class HealthController {
  constructor(private readonly db: PrismaService) {}
  /** Depends on nothing else, so an outage elsewhere does not restart healthy servers. */
  @Public() @SkipThrottle() @Get('live') live() { return { status: 'ok' }; }
  @Public() @Get('ready') async ready() { await this.db.$queryRaw`SELECT 1`; return { status: 'ok' }; }
}

@Module({
  imports: [
    ConfigModule, DatabaseModule,
    LoggerModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({
        pinoHttp: {
          level: env.LOG_LEVEL, genReqId: () => randomUUID(), autoLogging: { ignore: (r: { url?: string }) => !!r.url?.includes('/health/') },
          // Method, path and status only: bodies, tokens and cookies never reach the log.
          serializers: { req: (r: { id: string; method: string; url: string }) => ({ id: r.id, method: r.method, url: r.url?.split('?')[0] }), res: (r: { statusCode: number }) => ({ statusCode: r.statusCode }) },
        },
      }),
    }),
    ThrottlerModule.forRootAsync({ inject: [ENV], useFactory: (env: Env) => ({ throttlers: [{ ttl: 60_000, limit: 300 }], storage: env.REDIS_URL ? new RedisThrottlerStorage(env.REDIS_URL) : undefined }) }),
    MailModule, AuditModule, AuthModule, SsoModule, AccessModule, ClientsModule, OpsModule, IntegrationsModule, RealtimeModule, OrganizationsModule, AccountsModule, CounterpartiesModule, TransactionsModule, ComplianceModule, DocumentsModule, TreasuryModule, ReportsModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard }, { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: WireInterceptor }, { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule {}
