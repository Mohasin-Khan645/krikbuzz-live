import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { getRedisClient, isRedisReady } from '../lib/cache.js';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      tokenJti?: string;
      tokenExp?: number;
    }
  }
}

interface JwtPayload {
  sub: string;
  email: string;
  role: Role;
  jti?: string;
  exp?: number;
}

const REVOKED_KEY_PREFIX = 'jwt:revoked:';

export function signAuthToken(user: AuthUser): string {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      jti: crypto.randomUUID(),
    },
    env.JWT_SECRET,
    {
      algorithm: 'HS256',
      expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
    }
  );
}

export async function revokeToken(
  jti?: string,
  exp?: number
): Promise<'postgres+redis' | 'postgres' | 'redis' | 'client-only'> {
  if (!jti) return 'client-only';
  const nowSec = Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, exp && exp > nowSec ? exp - nowSec : 7 * 86_400);
  const expiresAt = new Date((nowSec + ttlSec) * 1000);

  let pgSaved = false;
  try {
    await prisma.revokedToken.upsert({
      where: { jti },
      update: { expiresAt },
      create: { jti, expiresAt },
    });
    pgSaved = true;
    // Opportunistic expired-row cleanup to keep free-tier Postgres storage minimal.
    prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => {});
  } catch {
    pgSaved = false;
  }

  let redisSaved = false;
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      await redis.set(`${REVOKED_KEY_PREFIX}${jti}`, '1', 'EX', ttlSec);
      redisSaved = true;
    } catch {
      redisSaved = false;
    }
  }

  if (pgSaved && redisSaved) return 'postgres+redis';
  if (pgSaved) return 'postgres';
  if (redisSaved) return 'redis';
  return 'client-only';
}

export async function isTokenRevoked(jti?: string): Promise<boolean> {
  if (!jti) return false;
  const redis = getRedisClient();
  if (redis && isRedisReady()) {
    try {
      if ((await redis.exists(`${REVOKED_KEY_PREFIX}${jti}`)) === 1) {
        return true;
      }
    } catch {
      // Fall through to authoritative PostgreSQL check.
    }
  }

  // Authoritative durable check (survives Redis restarts or outages).
  try {
    const row = await prisma.revokedToken.findUnique({
      where: { jti },
      select: { expiresAt: true },
    });
    if (!row) return false;
    const remainingSec = Math.floor((row.expiresAt.getTime() - Date.now()) / 1000);
    if (remainingSec <= 0) {
      prisma.revokedToken.deleteMany({ where: { jti } }).catch(() => {});
      return false;
    }
    if (redis && isRedisReady()) {
      redis.set(`${REVOKED_KEY_PREFIX}${jti}`, '1', 'EX', remainingSec).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authentication token missing' });
    return;
  }

  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
    }) as Partial<JwtPayload>;
    if (!decoded || typeof decoded.sub !== 'string' || !decoded.sub.trim()) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }

    if (await isTokenRevoked(decoded.jti)) {
      res.status(401).json({ error: 'Token has been revoked. Please log in again.' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.sub },
      select: { id: true, name: true, email: true, role: true },
    });

    if (!user) {
      res.status(401).json({ error: 'Invalid or expired session' });
      return;
    }

    req.user = user;
    req.tokenJti = decoded.jti;
    req.tokenExp = decoded.exp;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

export async function optionalAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next();
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next();
    return;
  }
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
    }) as Partial<JwtPayload>;
    if (decoded && typeof decoded.sub === 'string' && decoded.sub.trim()) {
      if (await isTokenRevoked(decoded.jti)) {
        next();
        return;
      }
      const user = await prisma.user.findUnique({
        where: { id: decoded.sub },
        select: { id: true, name: true, email: true, role: true },
      });
      if (user) {
        req.user = user;
        req.tokenJti = decoded.jti;
        req.tokenExp = decoded.exp;
      }
    }
  } catch {
    // Ignore invalid optional token and proceed anonymously
  }
  next();
}

export function requireRole(role: Role) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.user.role !== role) {
      res.status(403).json({ error: 'Forbidden: insufficient permissions' });
      return;
    }
    next();
  };
}
