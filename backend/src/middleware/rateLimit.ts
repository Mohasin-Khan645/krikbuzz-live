import type { Request, Response, NextFunction } from 'express';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

const memoryBuckets = new Map<string, number[]>();
let redisClient: Redis | null = null;

if (env.REDIS_URL) {
  try {
    redisClient = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
    redisClient.connect().catch(() => {
      redisClient = null;
    });
    redisClient.on('error', () => {
      // swallow runtime errors and fall back to memory window
    });
  } catch {
    redisClient = null;
  }
}

async function checkSlidingWindow(
  namespace: string,
  subject: string,
  maxRequests: number,
  windowMs: number
): Promise<{ allowed: boolean; retryAfterMs: number }> {
  const now = Date.now();

  if (redisClient && redisClient.status === 'ready') {
    try {
      const key = `ratelimit:${namespace}:${subject}`;
      const minScore = now - windowMs;
      const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;
      const readTx = redisClient.multi();
      readTx.zremrangebyscore(key, 0, minScore);
      readTx.zcard(key);
      const results = await readTx.exec();
      const count = Number(results?.[1]?.[1] ?? 0);
      if (count >= maxRequests) {
        const oldest = await redisClient.zrange(key, 0, 0, 'WITHSCORES');
        const oldestTs = oldest.length >= 2 ? Number(oldest[1]) : now;
        return { allowed: false, retryAfterMs: Math.max(500, windowMs - (now - oldestTs)) };
      }
      const writeTx = redisClient.multi();
      writeTx.zadd(key, now, member);
      writeTx.pexpire(key, windowMs + 1000);
      await writeTx.exec();
      return { allowed: true, retryAfterMs: 0 };
    } catch (err) {
      logger.warn('Redis rate limiter failed, falling back to local window', {
        namespace,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const memKey = `${namespace}:${subject}`;
  const timestamps = (memoryBuckets.get(memKey) ?? []).filter((t) => now - t < windowMs);
  if (timestamps.length >= maxRequests) {
    const oldestTs = timestamps[0] ?? now;
    memoryBuckets.set(memKey, timestamps);
    return { allowed: false, retryAfterMs: Math.max(500, windowMs - (now - oldestTs)) };
  }

  timestamps.push(now);
  memoryBuckets.set(memKey, timestamps);
  return { allowed: true, retryAfterMs: 0 };
}

export async function checkChatRateLimit(userId: string): Promise<{ allowed: boolean; retryAfterMs: number }> {
  return checkSlidingWindow('chat', userId, 5, 10_000);
}

export function resetRateLimitsForTest(): void {
  memoryBuckets.clear();
}

export async function chatRateLimitMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const check = await checkChatRateLimit(req.user.id);
  if (!check.allowed) {
    const retrySec = Math.ceil(check.retryAfterMs / 1000);
    res.setHeader('Retry-After', String(retrySec));
    res.status(429).json({
      error: 'Rate limit exceeded: maximum 5 messages per 10 seconds',
      retryAfterSeconds: retrySec,
    });
    return;
  }

  next();
}

export function createIpRateLimit(namespace: string, maxRequests: number, windowMs: number) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const subject = req.ip || req.socket.remoteAddress || 'unknown';
    const check = await checkSlidingWindow(namespace, subject, maxRequests, windowMs);
    if (!check.allowed) {
      const retrySec = Math.ceil(check.retryAfterMs / 1000);
      res.setHeader('Retry-After', String(retrySec));
      res.status(429).json({
        error: 'Too many requests. Please slow down and try again shortly.',
        retryAfterSeconds: retrySec,
      });
      return;
    }
    next();
  };
}

export const authRateLimitMiddleware = createIpRateLimit('auth', 30, 60_000);
export const askRateLimitMiddleware = createIpRateLimit('ask', 20, 60_000);
export const predictionRateLimitMiddleware = createIpRateLimit('predictions', 30, 60_000);

export async function aiRateLimitMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  const subject = req.user?.id || req.ip || req.socket.remoteAddress || 'unknown';
  const check = await checkSlidingWindow('ai', subject, 15, 60_000);
  if (!check.allowed) {
    const retrySec = Math.ceil(check.retryAfterMs / 1000);
    res.setHeader('Retry-After', String(retrySec));
    res.status(429).json({
      error: 'AI request limit reached. Please wait a moment before asking again.',
      retryAfterSeconds: retrySec,
    });
    return;
  }
  next();
}
