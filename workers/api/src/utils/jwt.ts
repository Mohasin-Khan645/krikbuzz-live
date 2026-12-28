import { SignJWT, jwtVerify } from 'jose';
import type { Env } from '../types/env.js';
import { HttpError } from './http.js';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: 'fan' | 'admin';
}

export interface VerifiedTokenPayload {
  sub: string;
  email: string;
  role: 'fan' | 'admin';
  jti?: string;
  exp?: number;
}

export function parseExpiresInSeconds(expiresIn: string | undefined): number {
  const raw = (expiresIn ?? '24h').trim();
  const match = raw.match(/^(\d+)\s*([smhd])?$/i);
  if (!match) return 24 * 3600;
  const amount = Number(match[1]);
  const unit = (match[2] ?? 's').toLowerCase();
  if (unit === 'd') return amount * 86_400;
  if (unit === 'h') return amount * 3600;
  if (unit === 'm') return amount * 60;
  return amount;
}

const INSECURE_PLACEHOLDER_PATTERNS = [/placeholder/i, /change[-_]?me/i, /dev[-_]?secret/i, /^secret$/i];

export function isJwtSecretValid(env: Env): boolean {
  const secret = (env.JWT_SECRET ?? '').trim();
  if (!secret || secret.length < 32) {
    return env.REQUIRE_PRODUCTION_SECRETS !== 'true' && secret.length >= 16;
  }
  if (env.REQUIRE_PRODUCTION_SECRETS === 'true') {
    for (const rx of INSECURE_PLACEHOLDER_PATTERNS) {
      if (rx.test(secret)) return false;
    }
  }
  return true;
}

export async function signAuthToken(user: AuthUser, env: Env): Promise<{ token: string; jti: string; exp: number }> {
  if (!isJwtSecretValid(env)) {
    throw new Error('JWT_SECRET is missing, too short, or a placeholder value');
  }
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, parseExpiresInSeconds(env.JWT_EXPIRES_IN));
  const exp = nowSec + ttlSec;
  const jti = crypto.randomUUID();

  const token = await new SignJWT({
    email: user.email,
    role: user.role,
    jti,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt(nowSec)
    .setExpirationTime(exp)
    .sign(secret);

  return { token, jti, exp };
}

export async function verifyAuthToken(token: string, env: Env): Promise<VerifiedTokenPayload | null> {
  if (!token || !isJwtSecretValid(env)) {
    return null;
  }
  try {
    const secret = new TextEncoder().encode(env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      return null;
    }
    return {
      sub: payload.sub,
      email: typeof payload.email === 'string' ? payload.email : '',
      role: payload.role === 'admin' ? 'admin' : 'fan',
      jti: typeof payload.jti === 'string' ? payload.jti : undefined,
      exp: typeof payload.exp === 'number' ? payload.exp : undefined,
    };
  } catch {
    return null;
  }
}

export async function revokeToken(env: Env, jti?: string, exp?: number): Promise<'d1' | 'client-only'> {
  if (!jti) return 'client-only';
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, exp && exp > nowSec ? exp - nowSec : 7 * 86_400);
  const expiresAt = new Date((nowSec + ttlSec) * 1000).toISOString();

  try {
    await env.DB.prepare(
      `INSERT INTO revoked_tokens (jti, expires_at) VALUES (?, ?)
       ON CONFLICT(jti) DO UPDATE SET expires_at = excluded.expires_at`
    )
      .bind(jti, expiresAt)
      .run();

    // Opportunistic expired-row cleanup
    await env.DB.prepare(`DELETE FROM revoked_tokens WHERE expires_at < ?`)
      .bind(new Date().toISOString())
      .run()
      .catch(() => {});

    return 'd1';
  } catch {
    return 'client-only';
  }
}

export async function isTokenRevoked(env: Env, jti?: string): Promise<boolean> {
  if (!jti) return false;
  try {
    const row = await env.DB.prepare(`SELECT expires_at FROM revoked_tokens WHERE jti = ? LIMIT 1`)
      .bind(jti)
      .first<{ expires_at: string }>();
    if (!row) return false;
    if (Date.parse(row.expires_at) <= Date.now()) {
      await env.DB.prepare(`DELETE FROM revoked_tokens WHERE jti = ?`).bind(jti).run().catch(() => {});
      return false;
    }
    return true;
  } catch {
    // Fail closed: never authenticate a token when revocation status cannot be confirmed.
    throw new HttpError(503, 'Authentication verification temporarily unavailable', 'REVOCATION_CHECK_FAILED');
  }
}
