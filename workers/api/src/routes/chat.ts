import { Hono } from 'hono';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { chatMessages, matches } from '../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { chatRateLimit } from '../middleware/rateLimit.js';
import { moderateChatMessage } from '../services/aiService.js';
import { HttpError, parseJsonBody } from '../utils/http.js';
import { broadcastMatchEvent } from '../utils/realtime.js';

export const chatRouter = new Hono<AppEnv>();

const chatSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(400, 'Message must be 400 characters or fewer'),
});

chatRouter.get('/matches/:id/chat', async (c) => {
  const matchId = c.req.param('id');
  const db = createDb(c.env.DB);
  const exists = await db.select({ id: matches.id }).from(matches).where(eq(matches.id, matchId)).limit(1);
  if (exists.length === 0) throw new HttpError(404, 'Match not found');

  const rows = await db
    .select({
      id: chatMessages.id,
      matchId: chatMessages.matchId,
      userId: chatMessages.userId,
      userName: chatMessages.userName,
      content: chatMessages.content,
      createdAt: chatMessages.createdAt,
    })
    .from(chatMessages)
    .where(and(eq(chatMessages.matchId, matchId), eq(chatMessages.moderationStatus, 'allowed')))
    .orderBy(desc(chatMessages.createdAt))
    .limit(80);

  return c.json({ messages: rows.reverse() });
});

chatRouter.post('/matches/:id/chat', requireAuth, chatRateLimit, async (c) => {
  const matchId = c.req.param('id');
  const db = createDb(c.env.DB);
  const exists = await db.select({ id: matches.id }).from(matches).where(eq(matches.id, matchId)).limit(1);
  if (exists.length === 0) throw new HttpError(404, 'Match not found');

  const input = chatSchema.parse(await parseJsonBody(c.req.raw));
  const user = c.get('user')!;
  const moderation = await moderateChatMessage(c.env, input.content);
  const now = nowIso();

  if (!moderation.allowed) {
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO chat_messages (id, match_id, user_id, user_name, content, moderation_status, moderation_reason, created_at)
         VALUES (?, ?, ?, ?, ?, 'blocked', ?, ?)`
      ).bind(generateId(), matchId, user.id, user.name, input.content, moderation.reason ?? 'Blocked by moderation policy', now),
      c.env.DB.prepare(
        `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
         VALUES (?, ?, 'chat_blocked', 'warn', ?, ?)`
      ).bind(generateId(), matchId, `Blocked message from ${user.email} (${moderation.provider})`, now),
    ]);

    return c.json(
      {
        error: moderation.reason || 'Message blocked by moderation policy',
        blocked: true,
      },
      422
    );
  }

  const id = generateId();
  await c.env.DB.prepare(
    `INSERT INTO chat_messages (id, match_id, user_id, user_name, content, moderation_status, created_at)
     VALUES (?, ?, ?, ?, ?, 'allowed', ?)`
  )
    .bind(id, matchId, user.id, user.name, input.content, now)
    .run();

  const saved = {
    id,
    matchId,
    userId: user.id,
    userName: user.name,
    content: input.content,
    createdAt: now,
  };

  await broadcastMatchEvent(c.env, matchId, {
    type: 'chat',
    matchId,
    data: saved,
  });

  return c.json({ message: saved }, 201);
});
