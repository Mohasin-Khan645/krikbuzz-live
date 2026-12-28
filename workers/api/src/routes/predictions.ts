import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { requireAuth } from '../middleware/auth.js';
import { predictionRateLimit } from '../middleware/rateLimit.js';
import {
  getCurrentOverStatus,
  getLeaderboard,
  getUserPredictions,
  submitPrediction,
} from '../services/predictionService.js';
import { parseJsonBody } from '../utils/http.js';

export const predictionsRouter = new Hono<AppEnv>();

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(50),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

predictionsRouter.post('/matches/:id/predictions', requireAuth, predictionRateLimit, async (c) => {
  const body = predictionSchema.parse(await parseJsonBody(c.req.raw));
  const prediction = await submitPrediction(c.env, {
    userId: c.get('user')!.id,
    matchId: c.req.param('id'),
    innings: body.innings,
    over: body.over,
    bucket: body.bucket,
  });
  return c.json({ prediction }, 201);
});

predictionsRouter.get('/matches/:id/predictions/me', requireAuth, async (c) => {
  const matchId = c.req.param('id');
  const [mine, overStatus] = await Promise.all([
    getUserPredictions(c.env, c.get('user')!.id, matchId),
    getCurrentOverStatus(c.env, matchId),
  ]);
  return c.json({ ...mine, overStatus });
});

predictionsRouter.get('/matches/:id/predictions/status', async (c) => {
  const overStatus = await getCurrentOverStatus(c.env, c.req.param('id'));
  return c.json({ overStatus });
});

predictionsRouter.get('/matches/:id/leaderboard', async (c) => {
  const leaderboard = await getLeaderboard(c.env, c.req.param('id'));
  return c.json({ leaderboard });
});
