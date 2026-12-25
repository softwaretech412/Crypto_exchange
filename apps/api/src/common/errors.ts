import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '../generated/prisma/client.js';

export class AppError extends HttpException {
  constructor(status: HttpStatus, readonly code: string, message: string, readonly details?: unknown) {
    super(message, status);
  }
}
export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (code: string, message: string) => new AppError(409, code, message);
export const forbidden = (message: string, code = 'FORBIDDEN') => new AppError(403, code, message);
export const invalid = (message: string, code = 'INVALID_REQUEST') => new AppError(422, code, message);

/** An external provider call that did not succeed. */
export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    /** REJECTED: refused, nothing happened. NOT_SENT: never processed, safe to retry. UNKNOWN: outcome not known. */
    readonly outcome: 'REJECTED' | 'NOT_SENT' | 'UNKNOWN',
    message: string,
  ) {
    super(`${provider}: ${message}`);
  }
}

@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');

  catch(err: unknown, host: ArgumentsHost) {
    if (host.getType() !== 'http') return;
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request & { id?: string }>();
    const { status, code, message, details } = this.describe(err);
    if (status >= 500 && !(err instanceof AppError)) this.log.error(err instanceof Error ? err.stack : String(err));
    if (res.headersSent) return;
    res.status(status).json({ error: { code, message, details, requestId: req.id } });
  }

  private describe(err: unknown): { status: number; code: string; message: string; details?: unknown } {
    if (err instanceof AppError) return { status: err.getStatus(), code: err.code, message: err.message, details: err.details };
    if (err instanceof HttpException) {
      const body = err.getResponse() as { message?: string | string[] } | string;
      const msg = typeof body === 'string' ? body : body.message;
      if (Array.isArray(msg)) return { status: 422, code: 'VALIDATION_FAILED', message: msg[0] ?? 'Invalid request', details: msg };
      return { status: err.getStatus(), code: HttpStatus[err.getStatus()] ?? 'ERROR', message: msg ?? err.message };
    }
    if (err instanceof ProviderError) return { status: 502, code: 'PROVIDER_ERROR', message: err.message };
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
      return { status: 409, code: 'ALREADY_EXISTS', message: 'A record with these details already exists' };
    return { status: 500, code: 'INTERNAL', message: 'Unexpected error. Quote the request ID to support.' };
  }
}
