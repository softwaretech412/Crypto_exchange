import { z } from 'zod';

const blank = (v: unknown) => (v === '' ? undefined : v);
const optional = z.preprocess(blank, z.string().optional());
const url = z.preprocess(blank, z.url().optional());
const countries = z.string().default('').transform((s) => s.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean));

const isTimeZone = (tz?: string) => {
  try {
    return !!tz && !!new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    return false;
  }
};

const schema = z
  .object({
    APP_ENV: z.enum(['sandbox', 'production']),
    PORT: z.coerce.number().int().default(4000),
    WEB_ORIGIN: z.url(),
    DATABASE_URL: z.string().min(1),
    JWT_SECRET: z.string().min(32),
    MASTER_KEY: z.string().refine((s) => Buffer.from(s, 'base64').length === 32, 'must be 32 bytes, base64'),
    WORKER_ENABLED: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
    REDIS_URL: optional,
    LOG_LEVEL: z.string().default('info'),
    REPORTING_THRESHOLD_USD: z.coerce.number().positive().default(10_000),
    DUAL_APPROVAL_USD: z.coerce.number().positive().default(100_000),
    RISK_HOLD_SCORE: z.coerce.number().int().positive().default(60),
    /** Repeated amounts just under the reporting threshold are looked for over this many days, and act from this count. */
    PATTERN_WINDOW_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    PATTERN_COUNT: z.coerce.number().int().min(2).default(5),
    PROHIBITED_COUNTRIES: countries,
    HIGH_RISK_COUNTRIES: countries,
    MODERN_TREASURY_ORG_ID: optional,
    MODERN_TREASURY_API_KEY: optional,
    MODERN_TREASURY_TIMEZONE: optional,
    FIREBLOCKS_API_KEY: optional,
    FIREBLOCKS_SECRET_KEY_PATH: optional,
    FIREBLOCKS_BASE_URL: url,
    FIREBLOCKS_ASSET_IDS: z.preprocess(blank, z.string().default('{}')).transform((s, ctx) => {
      try {
        return z.record(z.string(), z.string()).parse(JSON.parse(s as string));
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be a JSON object of strings' });
        return z.NEVER;
      }
    }),
    SMTP_URL: z.preprocess(blank, z.url({ protocol: /^smtps?$/ }).optional()),
    EMAIL_FROM: optional,
    ALERT_EMAIL: z.preprocess(blank, z.email().optional()),
    METRICS_TOKEN: z.preprocess(blank, z.string().min(32).optional()),
    /** Identity providers that institutions may use. A leading dot allows every name below it. */
    OIDC_ISSUER_HOSTS: z.preprocess(blank, z.string().default('login.microsoftonline.com,accounts.google.com,.okta.com,.auth0.com,.onelogin.com')).transform((s) => (s as string).split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)),
    OPENSANCTIONS_API_KEY: optional,
    RATES_PROVIDER: z.preprocess(blank, z.enum(['coinbase']).optional()),
    ETHEREUM_RPC_URL: url,
    POLYGON_RPC_URL: url,
    BSC_RPC_URL: url,
    BITCOIN_ESPLORA_URL: url,
    SOLANA_RPC_URL: url,
  })
  .superRefine((e, ctx) => {
    const need = (ok: boolean, path: string, message: string) => ok || ctx.addIssue({ code: 'custom', path: [path], message });
    need(!e.MODERN_TREASURY_ORG_ID === !e.MODERN_TREASURY_API_KEY, 'MODERN_TREASURY_API_KEY', 'set it together with MODERN_TREASURY_ORG_ID');
    need(!e.MODERN_TREASURY_API_KEY || isTimeZone(e.MODERN_TREASURY_TIMEZONE), 'MODERN_TREASURY_TIMEZONE', 'must be the bank time zone, e.g. America/New_York');
    need(!e.SMTP_URL === !e.EMAIL_FROM, 'EMAIL_FROM', 'set it together with SMTP_URL');
    need(!e.ALERT_EMAIL || !!e.SMTP_URL, 'SMTP_URL', 'needed to send alerts to ALERT_EMAIL');
    if (e.APP_ENV !== 'production') return;
    need(!!e.SMTP_URL, 'SMTP_URL', 'required in production, so that nobody handles another person\'s sign-in link');
    need(!!e.REDIS_URL, 'REDIS_URL', 'required in production');
    need(e.WEB_ORIGIN.startsWith('https://'), 'WEB_ORIGIN', 'must be https in production');
    need(e.PROHIBITED_COUNTRIES.length > 0, 'PROHIBITED_COUNTRIES', 'required in production');
    need(!e.FIREBLOCKS_BASE_URL?.includes('sandbox') || !e.FIREBLOCKS_API_KEY, 'FIREBLOCKS_BASE_URL', 'sandbox host in production');
  });

export type Env = z.infer<typeof schema>;
export const ENV = Symbol('ENV');

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Names and reasons only. Never print values.
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
