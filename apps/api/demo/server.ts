// Runs the real API against simulated providers and a throwaway database, plus a page with the demo sign-ins.
// Started by scripts/demo.mjs.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createServer } from 'node:http';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.js';
import { totp } from '../src/common/crypto.js';
import { ENV, type Env } from '../src/config/env.js';
import { Integrations } from '../src/integrations/registry.js';
import { helperPage } from './helper-page.js';
import { demoProviders } from './providers.js';
import { seed } from './seed.js';

if (new URL(process.env.DATABASE_URL ?? 'x:/').pathname !== '/treasury_demo' || process.env.APP_ENV !== 'sandbox') throw new Error('The demo runs only on its own database. Start it with: npm run demo');

@Module({ imports: [AppModule] })
class DemoModule {}

const app = await NestFactory.create(DemoModule, { logger: ['error', 'warn'] });
configureApp(app);
const providers = demoProviders();
Object.assign(app.get(Integrations).adapters, providers.adapters);
const { PORT, WEB_ORIGIN } = app.get<Env>(ENV);
// This computer only: the sign-ins are shown on a page.
await app.listen(PORT, '127.0.0.1');
const { password, people } = await seed(app, `http://127.0.0.1:${PORT}`, providers);

const helperPort = PORT + 1;
const page = helperPage(WEB_ORIGIN, password, people);
const helper = createServer((req, res) => {
  // Another website must not be able to read this page by pointing its own name at this computer.
  if (req.headers.host !== `localhost:${helperPort}`) return void res.writeHead(403).end();
  res.setHeader('Cache-Control', 'no-store');
  if (req.url === '/codes') return void res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ left: 30 - (Math.floor(Date.now() / 1000) % 30), codes: people.map((p) => totp(p.secret)) }));
  res.setHeader('Content-Type', 'text/html; charset=utf-8').end(page);
});
helper.listen(helperPort, '127.0.0.1', () => process.send?.('ready'));
