import { type INestApplication, ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { ENV, type Env } from './config/env.js';
import { SocketAdapter } from './realtime/realtime.gateway.js';

/** Shared by the server and the tests, so tests exercise the real middleware. */
export function configureApp(app: INestApplication): void {
  const env = app.get<Env>(ENV);
  (app as NestExpressApplication).set('trust proxy', 1);
  app.setGlobalPrefix('api/v1');
  app.use(helmet({ contentSecurityPolicy: { directives: { 'script-src': ["'self'"] } } }));
  app.use(cookieParser());
  app.enableCors({ origin: env.WEB_ORIGIN, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useWebSocketAdapter(new SocketAdapter(app, env));
  app.enableShutdownHooks();
  const doc = new DocumentBuilder().setTitle('Treasury Platform API').setDescription(`Environment: ${env.APP_ENV}. Money values are decimal strings.`).setVersion('1').addBearerAuth().build();
  SwaggerModule.setup('api/docs', app, () => SwaggerModule.createDocument(app, doc));
}
