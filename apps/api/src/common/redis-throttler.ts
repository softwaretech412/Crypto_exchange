import type { OnApplicationShutdown } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { AppError } from './errors.js';
import { connectRedis } from './redis.js';

const SCRIPT = `
local blocked = redis.call('PTTL', KEYS[2])
if blocked > 0 then return {tonumber(ARGV[2]) + 1, blocked, 1, blocked} end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if hits > tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
  return {hits, ttl, 1, tonumber(ARGV[3])}
end
return {hits, ttl, 0, 0}`;

/** Shares rate limits between API instances. */
export class RedisThrottlerStorage implements ThrottlerStorage, OnApplicationShutdown {
  private readonly redis: Redis;
  constructor(url: string) { this.redis = connectRedis(url, { maxRetriesPerRequest: 1 }); }
  /** An open connection would keep the process alive after shutdown. */
  onApplicationShutdown() { this.redis.disconnect(); }

  async increment(key: string, ttl: number, limit: number, blockDuration: number, name: string) {
    const k = `throttle:{${name}:${key}}`;
    // Without the counters there is no protection against password guessing, so requests are refused until Redis is back.
    const reply = await this.redis.eval(SCRIPT, 2, k, `${k}:blocked`, ttl, limit, blockDuration || ttl).catch(() => { throw new AppError(503, 'UNAVAILABLE', 'The service is temporarily unavailable. Try again in a minute.'); });
    const [totalHits, expiry, blocked, blockedFor] = reply as [number, number, number, number];
    return { totalHits, timeToExpire: Math.ceil(expiry / 1000), isBlocked: blocked === 1, timeToBlockExpire: Math.ceil(blockedFor / 1000) };
  }
}
