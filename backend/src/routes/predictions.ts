import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { predictionRateLimitMiddleware } from '../middleware/rateLimit.js';
import {
  getCurrentOverStatus,
  getLeaderboard,
  getUserPredictions,
  submitPrediction,
} from '../services/predictionService.js';

export const predictionsRouter = Router();

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(50),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

predictionsRouter.post('/matches/:id/predictions', requireAuth, predictionRateLimitMiddleware, async (req, res, next) => {
  try {
    const body = predictionSchema.parse(req.body);
    const prediction = await submitPrediction({
      userId: req.user!.id,
      matchId: String(req.params.id),
      innings: body.innings,
      over: body.over,
      bucket: body.bucket,
    });

    res.status(201).json({ prediction });
  } catch (err) {
    next(err);
  }
});

predictionsRouter.get('/matches/:id/predictions/me', requireAuth, async (req, res, next) => {
  try {
    const [mine, overStatus] = await Promise.all([
      getUserPredictions(req.user!.id, String(req.params.id)),
      getCurrentOverStatus(String(req.params.id)),
    ]);
    res.json({ ...mine, overStatus });
  } catch (err) {
    next(err);
  }
});

predictionsRouter.get('/matches/:id/predictions/status', async (req, res, next) => {
  try {
    const overStatus = await getCurrentOverStatus(String(req.params.id));
    res.json({ overStatus });
  } catch (err) {
    next(err);
  }
});

predictionsRouter.get('/matches/:id/leaderboard', async (req, res, next) => {
  try {
    const leaderboard = await getLeaderboard(String(req.params.id));
    res.json({ leaderboard });
  } catch (err) {
    next(err);
  }
});
