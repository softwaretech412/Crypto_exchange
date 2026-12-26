import { Global, Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import nodemailer, { type Transporter, type TransportOptions } from 'nodemailer';
import { ProviderError } from '../common/errors.js';
import { ENV, type Env } from '../config/env.js';

/** Plain-text email. Contents never reach the log, because some carry one-time links. */
@Injectable()
export class MailerService implements OnApplicationShutdown {
  private readonly log = new Logger(MailerService.name);
  private readonly transport?: Transporter;

  constructor(@Inject(ENV) private readonly env: Env) {
    if (!env.SMTP_URL) return;
    const local = env.APP_ENV === 'sandbox' && ['127.0.0.1', 'localhost'].includes(new URL(env.SMTP_URL).hostname);
    // Links must not cross the internet readable, so an unencrypted mail server is refused.
    this.transport = nodemailer.createTransport({ url: env.SMTP_URL, requireTLS: !local && env.SMTP_URL.startsWith('smtp:'), connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 } as TransportOptions);
  }

  get enabled() { return !!this.transport; }

  /** Resolves only when the mail server accepted the message. That is not proof that it was delivered. */
  async send(to: string, subject: string, text: string): Promise<void> {
    if (!this.transport) throw new ProviderError('Email', 'NOT_SENT', 'no mail server is configured');
    const tag = this.env.APP_ENV === 'sandbox' ? '[Sandbox] ' : '';
    try {
      await this.transport.sendMail({ from: this.env.EMAIL_FROM, to, subject: `${tag}${subject}`, text });
    } catch (e) {
      this.log.error(`Email "${subject}" was not accepted: ${(e as { code?: string }).code ?? 'unknown error'}`);
      throw new ProviderError('Email', 'UNKNOWN', 'the mail server did not accept the message');
    }
  }

  /** For information only: a failure is logged and does not undo what the email is about. */
  notify(to: string, subject: string, text: string): void {
    if (this.transport) void this.send(to, subject, text).catch(() => undefined);
  }

  onApplicationShutdown() { this.transport?.close(); }
}

@Global()
@Module({ providers: [MailerService], exports: [MailerService] })
export class MailModule {}
