import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { predictionResults, predictions, users } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { authRateLimit } from '../middleware/rateLimit.js';
import { getClientIp, HttpError, parseJsonBody } from '../utils/http.js';
import { isJwtSecretValid, revokeToken, signAuthToken } from '../utils/jwt.js';
import {
  equalizeLoginTiming,
  hashPasswordPbkdf2,
  verifyPasswordWithMigration,
} from '../utils/password.js';
import { verifyTurnstileIfConfigured } from '../utils/turnstile.js';

export const authRouter = new Hono<AppEnv>();

const signupSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    email: z.string().trim().email('Enter a valid email address').max(160),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    confirmPassword: z.string().min(1, 'Please confirm your password').optional(),
    turnstileToken: z.string().optional(),
  })
  .refine((data) => data.confirmPassword === undefined || data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
  turnstileToken: z.string().optional(),
});

// Signup ALWAYS assigns role='fan' — never trusts client-supplied role.
authRouter.post('/auth/signup', authRateLimit, async (c) => {
  if (!isJwtSecretValid(c.env)) {
    throw new HttpError(503, 'Authentication service is not configured with a valid production secret.');
  }
  const input = signupSchema.parse(await parseJsonBody(c.req.raw));

  const turnstile = await verifyTurnstileIfConfigured(c.env, input.turnstileToken, getClientIp(c.req.raw));
  if (!turnstile.ok) {
    throw new HttpError(403, turnstile.error || 'Turnstile verification failed');
  }

  const normalizedEmail = input.email.toLowerCase();
  const db = createDb(c.env.DB);
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, normalizedEmail))
    .limit(1);
  if (existing.length > 0) {
    throw new HttpError(409, 'An account with this email already exists');
  }

  const passwordHash = await hashPasswordPbkdf2(input.password);
  const id = generateId();
  const createdAt = nowIso();

  await db.insert(users).values({
    id,
    name: input.name,
    email: normalizedEmail,
    passwordHash,
    role: 'fan',
    createdAt,
    updatedAt: createdAt,
  });

  const user = { id, name: input.name, email: normalizedEmail, role: 'fan' as const, createdAt };
  const { token } = await signAuthToken(user, c.env);
  return c.json({ token, user }, 201);
});

authRouter.post('/auth/login', authRateLimit, async (c) => {
  if (!isJwtSecretValid(c.env)) {
    throw new HttpError(503, 'Authentication service is not configured with a valid production secret.');
  }
  const input = loginSchema.parse(await parseJsonBody(c.req.raw));

  const turnstile = await verifyTurnstileIfConfigured(c.env, input.turnstileToken, getClientIp(c.req.raw));
  if (!turnstile.ok) {
    throw new HttpError(403, turnstile.error || 'Turnstile verification failed');
  }

  const normalizedEmail = input.email.toLowerCase();
  const db = createDb(c.env.DB);
  const record = (await db.select().from(users).where(eq(users.email, normalizedEmail)).limit(1))[0];

  if (!record) {
    await equalizeLoginTiming(input.password);
    throw new HttpError(401, 'Invalid email or password');
  }

  const check = await verifyPasswordWithMigration(input.password, record.passwordHash, {
    allowLegacyBcrypt: c.env.ALLOW_LEGACY_BCRYPT_VERIFY === 'true',
  });

  if (check.legacyUnsupported) {
    throw new HttpError(
      403,
      'Legacy bcrypt password requires migration or password reset before login on Workers Free runtime.',
      'LEGACY_PASSWORD_MIGRATION_REQUIRED'
    );
  }

  if (!check.valid) {
    throw new HttpError(401, 'Invalid email or password');
  }

  // Progressive transparent rehash from legacy bcrypt -> PBKDF2-SHA256 upon successful login
  if (check.needsRehash) {
    const upgradedHash = await hashPasswordPbkdf2(input.password);
    await db
      .update(users)
      .set({ passwordHash: upgradedHash, updatedAt: nowIso() })
      .where(eq(users.id, record.id));
  }

  const user = {
    id: record.id,
    name: record.name,
    email: record.email,
    role: record.role as 'fan' | 'admin',
    createdAt: record.createdAt,
  };
  const { token } = await signAuthToken(user, c.env);
  return c.json({ token, user });
});

authRouter.post('/auth/logout', requireAuth, async (c) => {
  const revocation = await revokeToken(c.env, c.get('tokenJti'), c.get('tokenExp'));
  return c.json({ loggedOut: true, revocation });
});

authRouter.get('/auth/me', requireAuth, async (c) => {
  const sessionUser = c.get('user')!;
  const db = createDb(c.env.DB);
  const user = (
    await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(eq(users.id, sessionUser.id))
      .limit(1)
  )[0];

  if (!user) throw new HttpError(404, 'User not found');

  const rows = await db
    .select({
      pointsAwarded: predictionResults.pointsAwarded,
    })
    .from(predictions)
    .leftJoin(predictionResults, eq(predictionResults.predictionId, predictions.id))
    .where(eq(predictions.userId, user.id));

  const scoredCount = rows.filter((r) => r.pointsAwarded !== null && r.pointsAwarded !== undefined).length;
  const totalPoints = rows.reduce((sum, r) => sum + (r.pointsAwarded ?? 0), 0);
  const exactHits = rows.filter((r) => r.pointsAwarded === 10).length;

  return c.json({
    user,
    stats: {
      predictionsCount: rows.length,
      scoredCount,
      totalPoints,
      exactHits,
    },
  });
});
