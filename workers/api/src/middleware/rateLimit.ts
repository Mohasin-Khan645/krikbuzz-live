import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types/hono.js';
import { checkRateLimit } from '../utils/coordinator.js';
import { getClientIp } from '../utils/http.js';

function createIpRateLimit(
  namespace: string,
  maxRequests: number,
  windowMs: number,
  errorMessage: string
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const subject = getClientIp(c.req.raw);
    const check = await checkRateLimit(c.env, namespace, subject, maxRequests, windowMs);
    if (!check.allowed) {
      const retrySec = Math.ceil(check.retryAfterMs / 1000);
      c.header('Retry-After', String(retrySec));
      return c.json({ error: errorMessage, retryAfterSeconds: retrySec }, 429);
    }
    await next();
  };
}

export const authRateLimit = createIpRateLimit(
  'auth',
  30,
  60_000,
  'Too many requests. Please slow down and try again shortly.'
);

export const askRateLimit = createIpRateLimit(
  'ask',
  20,
  60_000,
  'Too many requests. Please slow down and try again shortly.'
);

export const predictionRateLimit = createIpRateLimit(
  'predictions',
  30,
  60_000,
  'Too many requests. Please slow down and try again shortly.'
);

export const chatRateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Authentication required' }, 401);
  }
  const check = await checkRateLimit(c.env, 'chat', user.id, 5, 10_000);
  if (!check.allowed) {
    const retrySec = Math.ceil(check.retryAfterMs / 1000);
    c.header('Retry-After', String(retrySec));
    return c.json(
      {
        error: 'Rate limit exceeded: maximum 5 messages per 10 seconds',
        retryAfterSeconds: retrySec,
      },
      429
    );
  }
  await next();
};

export const aiRateLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get('user');
  const subject = user?.id || getClientIp(c.req.raw);
  const check = await checkRateLimit(c.env, 'ai', subject, 15, 60_000);
  if (!check.allowed) {
    const retrySec = Math.ceil(check.retryAfterMs / 1000);
    c.header('Retry-After', String(retrySec));
    return c.json(
      {
        error: 'AI request limit reached. Please wait a moment before asking again.',
        retryAfterSeconds: retrySec,
      },
      429
    );
  }
  await next();
};
