import { Logger } from '@nestjs/common';
import { Redis, type RedisOptions } from 'ioredis';

/** Reconnects by itself. Logs an outage once, not on every attempt. */
export function connectRedis(url: string, options: RedisOptions): Redis {
  const log = new Logger('Redis');
  const redis = new Redis(url, options);
  // Socket.IO ignores the promises of its Redis commands, so one that fails while shutting down would crash the process.
  // Callers that do wait for a result still get the error.
  const send = redis.sendCommand.bind(redis);
  redis.sendCommand = (...args) => {
    const reply = send(...args);
    if (reply instanceof Promise) reply.catch(() => undefined);
    return reply;
  };
  let down = false;
  redis.on('error', (e: Error) => { if (!down) log.error(`Connection failed: ${e.message}`); down = true; });
  redis.on('ready', () => { if (down) log.log('Connection restored'); down = false; });
  return redis;
}
