import { Router } from 'express';
import { z } from 'zod';
import { buildGroundedMatchFacts } from '../services/matchService.js';
import { answerMatchQuestion } from '../services/aiService.js';
import { askRateLimitMiddleware } from '../middleware/rateLimit.js';

export const askRouter = Router();

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, 'Question must be at least 3 characters')
    .max(300, 'Question must be 300 characters or fewer'),
});

askRouter.post('/matches/:id/ask', askRateLimitMiddleware, async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const { question } = askSchema.parse(req.body);

    // ALWAYS retrieve verified match facts from PostgreSQL first.
    const facts = await buildGroundedMatchFacts(matchId);
    const result = await answerMatchQuestion(question, facts);

    res.json({
      answer: result.answer,
      grounded: result.grounded,
      provider: result.provider,
      fallbackUsed: Boolean(result.fallbackUsed),
      warning: result.error ?? null,
      asOfSeq: facts.latestBall?.seq ?? 0,
    });
  } catch (err) {
    next(err);
  }
});
