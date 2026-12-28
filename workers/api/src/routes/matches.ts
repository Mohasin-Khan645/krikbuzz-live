import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { generateId, nowIso } from '../db/index.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getCricketDataProvider } from '../providers/index.js';
import { simulateNextBall } from '../services/deliveryService.js';
import { getBallsSince, getMatchDetail, listMatchesPaginated } from '../services/matchService.js';
import { HttpError, parseJsonBody } from '../utils/http.js';

export const matchesRouter = new Hono<AppEnv>();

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

matchesRouter.get('/matches', async (c) => {
  const filters = listQuerySchema.parse(c.req.query());
  const result = await listMatchesPaginated(c.env, filters);
  const provider = getCricketDataProvider(c.env).getStatus();
  return c.json({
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
});

matchesRouter.get('/matches/:id', async (c) => {
  const match = await getMatchDetail(c.env, c.req.param('id'));
  return c.json({ match });
});

matchesRouter.get('/matches/:id/balls', async (c) => {
  const since = z.coerce.number().int().nonnegative().default(0).parse(c.req.query('since') ?? 0);
  const limit = z.coerce.number().int().min(1).max(1000).default(200).parse(c.req.query('limit') ?? 200);
  const balls = await getBallsSince(c.env, c.req.param('id'), since, limit);
  return c.json({ balls });
});

matchesRouter.post('/matches/:id/simulate', requireAuth, requireRole('admin'), async (c) => {
  const matchId = c.req.param('id');
  const exists = await c.env.DB.prepare(`SELECT id FROM matches WHERE id = ? LIMIT 1`)
    .bind(matchId)
    .first<{ id: string }>();
  if (!exists) throw new HttpError(404, 'Match not found');

  const rawBody = await parseJsonBody(c.req.raw);
  const parsed = z
    .object({
      count: z.number().int().min(1).max(12).optional().default(1),
      forceRestart: z.boolean().optional().default(false),
    })
    .parse(rawBody ?? {});

  const generated = [];
  for (let i = 0; i < parsed.count; i += 1) {
    const outcome = await simulateNextBall(c.env, matchId, {
      forceRestartIfCompleted: parsed.forceRestart,
      executionCtx: c.executionCtx,
    });
    if (!outcome.skipped) {
      generated.push(outcome.ball);
    }
  }

  const user = c.get('user')!;
  await c.env.DB.prepare(
    `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
     VALUES (?, ?, 'admin_simulate', 'info', ?, ?)`
  )
    .bind(generateId(), matchId, `Admin ${user.email} triggered ${generated.length} simulated delivery/deliveries.`, nowIso())
    .run()
    .catch(() => {});

  return c.json(
    {
      simulated: generated.length,
      ball: generated[generated.length - 1] ?? null,
      balls: generated,
    },
    201
  );
});
