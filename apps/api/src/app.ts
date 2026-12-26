import { type INestApplication, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { ENV, type Env } from './config/env.js';
import { MetricsService } from './ops/ops.module.js';
import { SocketAdapter } from './realtime/realtime.gateway.js';

/** Shared by the server and the tests, so tests exercise the real middleware. */
export function configureApp(app: INestApplication): void {
  const env = app.get<Env>(ENV);
  (app as NestExpressApplication).set('trust proxy', 1);
  app.setGlobalPrefix('api/v1');
  app.use(app.get(MetricsService).middleware);
  app.use(helmet({ contentSecurityPolicy: { directives: { 'script-src': ["'self'"] } } }));
  app.use(cookieParser());
  app.enableCors({ origin: env.WEB_ORIGIN, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useWebSocketAdapter(new SocketAdapter(app, env));
  app.enableShutdownHooks();
  // Idle connections must outlive those of the web server and load balancer in front (60 seconds is common).
  // Otherwise they send a request into a connection that was just closed here, and the user waits for nothing.
  Object.assign(app.getHttpServer(), { keepAliveTimeout: 75_000, headersTimeout: 80_000 });
  const doc = new DocumentBuilder().setTitle('Treasury Platform API').setDescription(`Environment: ${env.APP_ENV}. Money values are decimal strings.`).setVersion('1').addBearerAuth().build();
  SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app, doc));
}
