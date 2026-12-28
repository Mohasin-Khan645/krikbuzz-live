import { jwtVerify } from 'jose';
import type { Env } from '../types/env.js';
import { isJwtSecretValid } from './jwt.js';

export interface VerifiedWsAuth {
  ok: true;
  userId?: string;
  role?: 'fan' | 'admin';
  jti?: string;
}

export interface RejectedWsAuth {
  ok: false;
  status: 401 | 403 | 503;
  error: string;
}

/**
 * Cross-Site WebSocket Hijacking (CSWSH) Origin validation.
 * - Non-browser clients without an `Origin` header are allowed.
 * - Same-host origins are allowed.
 * - Origins listed in `env.CORS_ORIGIN` (comma-separated exact origins) are allowed.
 * - In staging/production, unknown browser origins are rejected with HTTP 403.
 */
export function validateWsOrigin(request: Request, env: Env): { ok: true } | { ok: false; status: 403; error: string } {
  const originHeader = request.headers.get('origin');
  if (!originHeader) {
    return { ok: true };
  }

  const reqHost = new URL(request.url).host;
  let originHost = '';
  try {
    originHost = new URL(originHeader).host;
  } catch {
    return { ok: false, status: 403, error: 'Malformed Origin header' };
  }

  if (originHost === reqHost) {
    return { ok: true };
  }

  const allowed = (env.CORS_ORIGIN || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  if (allowed.includes(originHeader)) {
    return { ok: true };
  }

  if (env.ENVIRONMENT === 'development' && allowed.includes('*')) {
    return { ok: true };
  }

  return { ok: false, status: 403, error: 'Forbidden WebSocket origin' };
}

/**
 * Optional JWT verification on WebSocket upgrade.
 * Public spectators can connect anonymously to watch live match rooms (matching existing wsHub).
 * When a token IS provided (via `Authorization: Bearer ...` or `?token=...`), it MUST be valid
 * (HS256, non-expired, non-empty `sub`, and NOT present in D1 `revoked_tokens`).
 */
export async function verifyOptionalWsAuth(
  request: Request,
  env: Env
): Promise<VerifiedWsAuth | RejectedWsAuth> {
  const url = new URL(request.url);
  const authHeader = request.headers.get('authorization');
  let token = '';

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice('Bearer '.length).trim();
  } else if (url.searchParams.has('token')) {
    token = (url.searchParams.get('token') ?? '').trim();
  }

  if (!token) {
    return { ok: true };
  }

  if (!isJwtSecretValid(env)) {
    return { ok: false, status: 401, error: 'Authentication service unavailable' };
  }

  try {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      return { ok: false, status: 401, error: 'Invalid authentication token' };
    }

    const jti = typeof payload.jti === 'string' ? payload.jti : undefined;
    if (jti) {
      let revoked: { expires_at: string } | null = null;
      try {
        revoked = await env.DB.prepare(
          `SELECT expires_at FROM revoked_tokens WHERE jti = ? LIMIT 1`
        )
          .bind(jti)
          .first<{ expires_at: string }>();
      } catch {
        return { ok: false, status: 503, error: 'Authentication verification temporarily unavailable' };
      }

      if (revoked && Date.parse(revoked.expires_at) > Date.now()) {
        return { ok: false, status: 401, error: 'Token has been revoked' };
      }
    }

    const role = payload.role === 'admin' ? 'admin' : 'fan';
    return { ok: true, userId: payload.sub, role, jti };
  } catch {
    return { ok: false, status: 401, error: 'Invalid or expired authentication token' };
  }
}

export function isValidMatchId(matchId: string): boolean {
  return /^[a-zA-Z0-9._-]{1,120}$/.test(matchId);
}
