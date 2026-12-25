import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { configureApp } from './app.js';
import { ENV, type Env } from './config/env.js';

const app = await NestFactory.create(AppModule, { bufferLogs: true });
app.useLogger(app.get(Logger));
configureApp(app);
const env = app.get<Env>(ENV);
await app.listen(env.PORT);
app.get(Logger).log(`API listening on port ${env.PORT} (${env.APP_ENV})`);
