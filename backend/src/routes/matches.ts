import { Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { getBallsSince, getMatchDetail, listMatchesPaginated } from '../services/matchService.js';
import { simulateNextBall } from '../services/simulatorCore.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../middleware/errorHandler.js';
import { getCricketDataProvider } from '../providers/index.js';

export const matchesRouter = Router();

const listQuerySchema = z.object({
  status: z.enum(['live', 'upcoming', 'completed', 'abandoned', 'cancelled', 'postponed']).optional(),
  category: z.string().max(40).optional(),
  seriesId: z.string().max(80).optional(),
  team: z.string().max(60).optional(),
  q: z.string().max(120).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tzOffsetMinutes: z.coerce.number().int().min(-720).max(840).optional(),
  includeDemo: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

matchesRouter.get('/matches', async (req, res, next) => {
  try {
    const filters = listQuerySchema.parse(req.query);
    const result = await listMatchesPaginated(filters);
    const provider = getCricketDataProvider().getStatus();
    res.json({
      matches: result.matches,
      meta: {
        total: result.total,
        page: result.page,
        limit: result.limit,
        totalPages: result.totalPages,
        counts: result.counts,
        providerConfigured: provider.configured,
        providerName: provider.name,
      },
    });
  } catch (err) {
    next(err);
  }
});

matchesRouter.get('/matches/:id', async (req, res, next) => {
  try {
    const match = await getMatchDetail(String(req.params.id));
    res.json({ match });
  } catch (err) {
    next(err);
  }
});

matchesRouter.get('/matches/:id/balls', async (req, res, next) => {
  try {
    const sinceSchema = z.coerce.number().int().nonnegative().default(0);
    const limitSchema = z.coerce.number().int().min(1).max(1000).default(200);
    const since = sinceSchema.parse(req.query.since ?? 0);
    const limit = limitSchema.parse(req.query.limit ?? 200);

    const balls = await getBallsSince(String(req.params.id), since, limit);
    res.json({ balls });
  } catch (err) {
    next(err);
  }
});

// Admin-only simulation endpoint (mandatory competition contract)
matchesRouter.post('/matches/:id/simulate', requireAuth, requireRole(Role.admin), async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
    if (!match) {
      throw new HttpError(404, 'Match not found');
    }

    const bodySchema = z
      .object({
        count: z.number().int().min(1).max(12).optional().default(1),
        forceRestart: z.boolean().optional().default(false),
      })
      .optional();

    const parsed = bodySchema.parse(req.body ?? {}) ?? { count: 1, forceRestart: false };
    const generated = [];

    for (let i = 0; i < parsed.count; i += 1) {
      const outcome = await simulateNextBall(matchId, { forceRestartIfCompleted: parsed.forceRestart });
      if (!outcome.skipped) {
        generated.push(outcome.ball);
      }
    }

    await prisma.matchEvent.create({
      data: {
        matchId,
        type: 'admin_simulate',
        severity: 'info',
        message: `Admin ${req.user!.email} triggered ${generated.length} simulated delivery/deliveries.`,
      },
    });

    res.status(201).json({
      simulated: generated.length,
      ball: generated[generated.length - 1] ?? null,
      balls: generated,
    });
  } catch (err) {
    next(err);
  }
});
