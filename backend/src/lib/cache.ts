import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

let redis: Redis | null = null;
let ready = false;

if (env.REDIS_URL) {
  try {
    redis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      lazyConnect: true,
      enableReadyCheck: true,
      keepAlive: 30_000,
      retryStrategy: (times) => Math.min(times * 500, 10_000),
    });
    redis.on('ready', () => {
      ready = true;
      logger.info('Redis cache connected');
    });
    redis.on('error', (err) => {
      ready = false;
      logger.debug('Redis cache error', { err: err.message });
    });
    redis.on('close', () => {
      ready = false;
    });
    redis.connect().catch(() => {
      ready = false;
    });
  } catch {
    redis = null;
  }
}

export function isRedisReady(): boolean {
  return Boolean(redis && ready);
}

export function getRedisClient(): Redis | null {
  return redis && ready ? redis : null;
}

export async function pingRedis(): Promise<{ configured: boolean; connected: boolean }> {
  if (!env.REDIS_URL || !redis) return { configured: false, connected: false };
  try {
    const pong = await redis.ping();
    return { configured: true, connected: pong === 'PONG' };
  } catch {
    return { configured: true, connected: false };
  }
}

export async function cacheGet<T>(key: string): Promise<T | null> {
  if (!redis || !ready) return null;
  try {
    const raw = await redis.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function cacheSet(key: string, value: unknown, ttlSeconds = 15): Promise<void> {
  if (!redis || !ready) return;
  try {
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // non-fatal cache write failure
  }
}

export async function cacheDel(keys: string[]): Promise<void> {
  if (!redis || !ready || keys.length === 0) return;
  try {
    await redis.del(...keys);
  } catch {
    // ignore
  }
}

/**
 * Non-blocking prefix invalidation using cursor-based SCAN + UNLINK.
 * Avoids Redis KEYS (O(N) event-loop blocking) and enforces a safe iteration bound.
 */
export async function cacheDelPrefix(prefix: string, maxKeys = 500): Promise<number> {
  if (!redis || !ready) return 0;
  try {
    let cursor = '0';
    let deleted = 0;
    let iterations = 0;
    const MAX_ITERATIONS = 50;
    const pattern = `${prefix}*`;

    do {
      const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      iterations += 1;

      if (batch.length > 0) {
        const remaining = maxKeys - deleted;
        const slice = batch.slice(0, remaining);
        if (slice.length > 0) {
          await redis.unlink(...slice);
          deleted += slice.length;
        }
      }
    } while (cursor !== '0' && deleted < maxKeys && iterations < MAX_ITERATIONS);

    return deleted;
  } catch {
    return 0;
  }
}

/**
 * Distributed lock for background sync workers.
 * Prevents duplicate sync execution across multiple API/worker replicas when Redis is enabled.
 */
export async function withDistributedLock<T>(
  lockKey: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<{ acquired: boolean; result?: T }> {
  if (!redis || !ready) {
    // Single-node fallback when Redis is absent
    const result = await fn();
    return { acquired: true, result };
  }

  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ok = await redis.set(lockKey, token, 'PX', ttlMs, 'NX');
  if (!ok) {
    return { acquired: false };
  }

  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    // Release only if we still own the lock token
    try {
      const current = await redis.get(lockKey);
      if (current === token) {
        await redis.del(lockKey);
      }
    } catch {
      // expires naturally via TTL
    }
  }
}

export async function closeRedisCache(): Promise<void> {
  if (redis) {
    try {
      await redis.quit();
    } catch {
      // ignore
    }
    redis = null;
    ready = false;
  }
}
