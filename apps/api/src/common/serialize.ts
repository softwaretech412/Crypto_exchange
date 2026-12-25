import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor, StreamableFile } from '@nestjs/common';
import { map } from 'rxjs';

/** Decimals become plain strings (never exponents or floats) and bigints become strings. */
export function toWire(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return typeof v === 'bigint' ? v.toString() : v;
  if (v instanceof Date) return v.toISOString();
  if (v instanceof StreamableFile || Buffer.isBuffer(v)) return v;
  if ('toFixed' in v && typeof v.toFixed === 'function') return (v.toFixed as () => string)();
  if (Array.isArray(v)) return v.map(toWire);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toWire(x)]));
}

@Injectable()
export class WireInterceptor implements NestInterceptor {
  intercept(_: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(map(toWire));
  }
}
