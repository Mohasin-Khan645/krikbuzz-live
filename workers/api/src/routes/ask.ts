import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { askRateLimit } from '../middleware/rateLimit.js';
import { answerMatchQuestion } from '../services/aiService.js';
import { buildGroundedMatchFacts } from '../services/matchService.js';
import { parseJsonBody } from '../utils/http.js';

export const askRouter = new Hono<AppEnv>();

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, 'Question must be at least 3 characters')
    .max(300, 'Question must be 300 characters or fewer'),
});

askRouter.post('/matches/:id/ask', askRateLimit, async (c) => {
  const matchId = c.req.param('id');
  const { question } = askSchema.parse(await parseJsonBody(c.req.raw));

  const facts = await buildGroundedMatchFacts(c.env, matchId);
  const result = await answerMatchQuestion(c.env, question, facts);

  return c.json({
    answer: result.answer,
    grounded: result.grounded,
    provider: result.provider,
    fallbackUsed: Boolean(result.fallbackUsed),
    warning: result.error ?? null,
    asOfSeq: facts.latestBall?.seq ?? 0,
  });
});
