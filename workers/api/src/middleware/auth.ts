import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types/hono.js';
import { HttpError } from '../utils/http.js';
import { isTokenRevoked, verifyAuthToken } from '../utils/jwt.js';

async function resolveUserFromRequest(c: Parameters<MiddlewareHandler<AppEnv>>[0]) {
  const header = c.req.header('authorization');
  if (!header || !header.startsWith('Bearer ')) {
    return { status: 'missing' as const };
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return { status: 'missing' as const };
  }

  const decoded = await verifyAuthToken(token, c.env);
  if (!decoded) {
    return { status: 'invalid' as const };
  }

  try {
    if (await isTokenRevoked(c.env, decoded.jti)) {
      return { status: 'revoked' as const };
    }
  } catch (err) {
    if (err instanceof HttpError && err.status === 503) {
      return { status: 'unavailable' as const };
    }
    return { status: 'unavailable' as const };
  }

  const user = await c.env.DB.prepare(
    `SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1`
  )
    .bind(decoded.sub)
    .first<{ id: string; name: string; email: string; role: 'fan' | 'admin' }>();

  if (!user) {
    return { status: 'invalid' as const };
  }

  return { status: 'ok' as const, user, jti: decoded.jti, exp: decoded.exp };
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const res = await resolveUserFromRequest(c);
  if (res.status === 'missing') {
    return c.json({ error: 'Authentication required' }, 401);
  }
  if (res.status === 'unavailable') {
    return c.json({ error: 'Authentication verification temporarily unavailable' }, 503);
  }
  if (res.status === 'revoked') {
    return c.json({ error: 'Token has been revoked. Please log in again.' }, 401);
  }
  if (res.status !== 'ok') {
    return c.json({ error: 'Invalid or expired token' }, 401);
  }

  c.set('user', res.user);
  c.set('tokenJti', res.jti);
  c.set('tokenExp', res.exp);
  await next();
};

export const optionalAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const res = await resolveUserFromRequest(c);
  if (res.status === 'unavailable') {
    return c.json({ error: 'Authentication verification temporarily unavailable' }, 503);
  }
  if (res.status === 'ok') {
    c.set('user', res.user);
    c.set('tokenJti', res.jti);
    c.set('tokenExp', res.exp);
  }
  await next();
};

export function requireRole(role: 'admin' | 'fan'): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) {
      return c.json({ error: 'Authentication required' }, 401);
    }
    if (user.role !== role) {
      return c.json({ error: 'Forbidden: insufficient permissions' }, 403);
    }
    await next();
  };
}
