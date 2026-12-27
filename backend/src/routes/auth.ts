import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { Role } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { requireAuth, revokeToken, signAuthToken } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';
import { authRateLimitMiddleware } from '../middleware/rateLimit.js';

export const authRouter = Router();

// Pre-computed bcrypt hash (cost 12) used to equalize timing when email is not found.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('krikbuzz-timing-equalizer-never-matches', 12);

const signupSchema = z
  .object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80),
    email: z.string().trim().email('Enter a valid email address').max(160),
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    confirmPassword: z.string().min(1, 'Please confirm your password').optional(),
  })
  .refine((data) => data.confirmPassword === undefined || data.password === data.confirmPassword, {
    message: 'Passwords do not match',
    path: ['confirmPassword'],
  });

const loginSchema = z.object({
  email: z.string().trim().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
});

// Signup ALWAYS assigns Role.fan — never trusts client-supplied role.
authRouter.post('/auth/signup', authRateLimitMiddleware, async (req, res, next) => {
  try {
    const input = signupSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      throw new HttpError(409, 'An account with this email already exists');
    }

    const passwordHash = await bcrypt.hash(input.password, 12);
    const user = await prisma.user.create({
      data: {
        name: input.name,
        email: normalizedEmail,
        passwordHash,
        role: Role.fan,
      },
      select: { id: true, name: true, email: true, role: true, createdAt: true },
    });

    const token = signAuthToken(user);
    res.status(201).json({ token, user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/auth/login', authRateLimitMiddleware, async (req, res, next) => {
  try {
    const input = loginSchema.parse(req.body);
    const normalizedEmail = input.email.toLowerCase();

    const record = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!record) {
      await bcrypt.compare(input.password, DUMMY_PASSWORD_HASH);
      throw new HttpError(401, 'Invalid email or password');
    }

    const valid = await bcrypt.compare(input.password, record.passwordHash);
    if (!valid) {
      throw new HttpError(401, 'Invalid email or password');
    }

    const user = {
      id: record.id,
      name: record.name,
      email: record.email,
      role: record.role,
      createdAt: record.createdAt,
    };
    const token = signAuthToken(user);
    res.json({ token, user });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/auth/logout', requireAuth, async (req, res) => {
  const revocation = await revokeToken(req.tokenJti, req.tokenExp);
  res.json({ loggedOut: true, revocation });
});

authRouter.get('/auth/me', requireAuth, async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        createdAt: true,
      },
    });
    if (!user) throw new HttpError(404, 'User not found');

    const predictions = await prisma.prediction.findMany({
      where: { userId: user.id },
      include: { result: true },
    });
    const totalPoints = predictions.reduce((sum, p) => sum + (p.result?.pointsAwarded ?? 0), 0);
    const exactHits = predictions.filter((p) => p.result?.pointsAwarded === 10).length;

    res.json({
      user,
      stats: {
        predictionsCount: predictions.length,
        scoredCount: predictions.filter((p) => p.result !== null).length,
        totalPoints,
        exactHits,
      },
    });
  } catch (err) {
    next(err);
  }
});
