import { Hono } from 'hono';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { aiConversations, aiMessages } from '../db/schema.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { aiRateLimit } from '../middleware/rateLimit.js';
import {
  askCricketAI,
  getGeminiConfigStatus,
  type ConversationTurn,
} from '../services/aiService.js';
import { getAiTelemetry } from '../utils/coordinator.js';
import { HttpError, parseJsonBody } from '../utils/http.js';

export const aiRouter = new Hono<AppEnv>();

const MAX_PROMPT_LENGTH = 1200;
const MAX_HISTORY_TURNS = 12;

const historyTurnSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(4000),
});

const aiChatSchema = z.object({
  message: z
    .string()
    .trim()
    .min(2, 'Please enter a cricket question (at least 2 characters).')
    .max(MAX_PROMPT_LENGTH, `Question must be ${MAX_PROMPT_LENGTH} characters or fewer.`),
  conversationId: z.string().trim().min(1).max(120).optional(),
  matchId: z.string().trim().min(1).max(120).optional(),
  history: z.array(historyTurnSchema).max(MAX_HISTORY_TURNS).optional(),
});

const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  matchId: z.string().trim().min(1).max(120).optional(),
});

function deriveTitle(message: string): string {
  const clean = message.replace(/\s+/g, ' ').trim();
  return clean.length > 52 ? `${clean.slice(0, 49)}...` : clean;
}

function safeJsonArray(raw: unknown): unknown[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

aiRouter.get('/ai/status', async (c) => {
  const status = getGeminiConfigStatus(c.env);
  const telemetry = await getAiTelemetry(c.env);
  return c.json({
    enabled: status.enabled,
    configured: status.configured && status.keyValidFormat,
    model: status.model,
    generationStatus: telemetry.generationStatus,
    searchGroundingEnabled: status.searchGroundingEnabled,
    searchGroundingStatus: telemetry.searchGroundingStatus,
    rpmRemaining: telemetry.budget.rpmRemaining,
    timeoutMs: status.timeoutMs,
  });
});

aiRouter.get('/ai/conversations', requireAuth, async (c) => {
  const user = c.get('user')!;
  const db = createDb(c.env.DB);
  const convs = await db
    .select()
    .from(aiConversations)
    .where(eq(aiConversations.userId, user.id))
    .orderBy(desc(aiConversations.updatedAt))
    .limit(30);

  const data = await Promise.all(
    convs.map(async (conv) => {
      const cntRow = await db
        .select({ cnt: sql<number>`COUNT(*)` })
        .from(aiMessages)
        .where(eq(aiMessages.conversationId, conv.id));
      return {
        id: conv.id,
        title: conv.title,
        matchId: conv.matchId,
        messageCount: Number(cntRow[0]?.cnt ?? 0),
        createdAt: conv.createdAt,
        updatedAt: conv.updatedAt,
      };
    })
  );

  return c.json({ conversations: data });
});

aiRouter.post('/ai/conversations', requireAuth, async (c) => {
  const body = createConversationSchema.parse(await parseJsonBody(c.req.raw));
  const user = c.get('user')!;
  const id = generateId();
  const now = nowIso();
  const title = body.title ?? 'New Cricket Chat';
  const matchId = body.matchId ?? null;

  await c.env.DB.prepare(
    `INSERT INTO ai_conversations (id, user_id, title, match_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(id, user.id, title, matchId, now, now)
    .run();

  return c.json(
    { conversation: { id, title, matchId, createdAt: now, updatedAt: now } },
    201
  );
});

aiRouter.get('/ai/conversations/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  const user = c.get('user')!;
  const db = createDb(c.env.DB);
  const conv = (await db.select().from(aiConversations).where(eq(aiConversations.id, id)).limit(1))[0];
  if (!conv || conv.userId !== user.id) {
    throw new HttpError(404, 'Conversation not found');
  }

  const msgs = await db
    .select()
    .from(aiMessages)
    .where(eq(aiMessages.conversationId, id))
    .orderBy(asc(aiMessages.createdAt))
    .limit(100);

  return c.json({
    conversation: {
      id: conv.id,
      title: conv.title,
      matchId: conv.matchId,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      messages: msgs.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        citations: safeJsonArray(m.citations),
        toolsUsed: safeJsonArray(m.toolsUsed),
        provider: m.provider,
        groundingStatus: m.groundingStatus,
        asOfSeq: m.asOfSeq,
        createdAt: m.createdAt,
      })),
    },
  });
});

aiRouter.delete('/ai/conversations/:id', requireAuth, async (c) => {
  const id = c.req.param('id');
  const user = c.get('user')!;
  const db = createDb(c.env.DB);
  const conv = (
    await db
      .select({ id: aiConversations.id, userId: aiConversations.userId })
      .from(aiConversations)
      .where(eq(aiConversations.id, id))
      .limit(1)
  )[0];
  if (!conv || conv.userId !== user.id) {
    throw new HttpError(404, 'Conversation not found');
  }
  await db.delete(aiConversations).where(eq(aiConversations.id, id));
  return c.json({ deleted: true, id });
});

async function loadConversationAndHistory(
  env: AppEnv['Bindings'],
  params: {
    userId?: string;
    conversationId?: string;
    clientHistory?: ConversationTurn[];
  }
): Promise<{ existingConversationId: string | null; history: ConversationTurn[] }> {
  if (!params.userId || !params.conversationId) {
    return {
      existingConversationId: null,
      history: (params.clientHistory ?? []).slice(-MAX_HISTORY_TURNS),
    };
  }

  const db = createDb(env.DB);
  const existing = (
    await db
      .select({ id: aiConversations.id, userId: aiConversations.userId })
      .from(aiConversations)
      .where(eq(aiConversations.id, params.conversationId))
      .limit(1)
  )[0];
  if (!existing || existing.userId !== params.userId) {
    throw new HttpError(404, 'Conversation not found');
  }

  const dbMessages = await db
    .select({ role: aiMessages.role, content: aiMessages.content })
    .from(aiMessages)
    .where(eq(aiMessages.conversationId, params.conversationId))
    .orderBy(desc(aiMessages.createdAt))
    .limit(MAX_HISTORY_TURNS);

  return {
    existingConversationId: params.conversationId,
    history: dbMessages.reverse().map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    })),
  };
}

/**
 * Atomically persists a completed user/assistant exchange inside one D1 batch.
 * Never writes an orphaned user message when Gemini fails with 429/502/503/504
 * or when an SSE stream aborts, preserving strictly alternating conversation history.
 */
async function persistCompletedTurn(
  env: AppEnv['Bindings'],
  params: {
    userId?: string;
    existingConversationId: string | null;
    matchId?: string;
    userMessage: string;
    userMessageAt: string;
    result: Awaited<ReturnType<typeof askCricketAI>>;
  }
): Promise<string | null> {
  if (!params.userId) return null;

  const isNew = !params.existingConversationId;
  const conversationId = params.existingConversationId ?? generateId();
  const assistantMs = Math.max(Date.now(), Date.parse(params.userMessageAt) + 1);
  const assistantAt = new Date(assistantMs).toISOString();

  const stmts: D1PreparedStatement[] = [];
  if (isNew) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO ai_conversations (id, user_id, title, match_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(conversationId, params.userId, deriveTitle(params.userMessage), params.matchId ?? null, params.userMessageAt, assistantAt)
    );
  } else {
    stmts.push(
      env.DB.prepare(`UPDATE ai_conversations SET updated_at = ? WHERE id = ?`).bind(assistantAt, conversationId)
    );
  }

  stmts.push(
    env.DB.prepare(
      `INSERT INTO ai_messages (id, conversation_id, role, content, created_at)
       VALUES (?, ?, 'user', ?, ?)`
    ).bind(generateId(), conversationId, params.userMessage, params.userMessageAt),
    env.DB.prepare(
      `INSERT INTO ai_messages (
         id, conversation_id, role, content, citations, tools_used, provider, grounding_status, as_of_seq, created_at
       ) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      generateId(),
      conversationId,
      params.result.answer,
      JSON.stringify(params.result.citations),
      JSON.stringify(params.result.toolsUsed),
      params.result.provider,
      params.result.groundingStatus,
      params.result.asOfSeq ?? null,
      assistantAt
    )
  );

  await env.DB.batch(stmts);
  return conversationId;
}

aiRouter.post('/ai/chat', optionalAuth, aiRateLimit, async (c) => {
  const input = aiChatSchema.parse(await parseJsonBody(c.req.raw));
  const user = c.get('user');
  const { existingConversationId, history } = await loadConversationAndHistory(c.env, {
    userId: user?.id,
    conversationId: input.conversationId,
    clientHistory: input.history,
  });

  const userMessageAt = nowIso();
  const result = await askCricketAI(c.env, {
    prompt: input.message,
    history,
    matchId: input.matchId,
    userId: user?.id,
  });

  if (result.errorCode && result.groundingStatus !== 'quota_unavailable') {
    const status =
      result.errorCode === 'rate_limit'
        ? 429
        : result.errorCode === 'unconfigured' || result.errorCode === 'disabled'
          ? 503
          : result.errorCode === 'timeout'
            ? 504
            : 502;
    return c.json(
      {
        error: result.error || result.answer,
        groundingStatus: result.groundingStatus,
        errorCode: result.errorCode,
        conversationId: existingConversationId,
      },
      status
    );
  }

  const conversationId = await persistCompletedTurn(c.env, {
    userId: user?.id,
    existingConversationId,
    matchId: input.matchId,
    userMessage: input.message,
    userMessageAt,
    result,
  });

  return c.json({
    answer: result.answer,
    citations: result.citations,
    toolsUsed: result.toolsUsed,
    provider: result.provider,
    model: result.model,
    groundingStatus: result.groundingStatus,
    groundingNote: result.groundingNote,
    asOfSeq: result.asOfSeq ?? null,
    conversationId,
  });
});

aiRouter.post('/ai/chat/stream', optionalAuth, aiRateLimit, async (c) => {
  const input = aiChatSchema.parse(await parseJsonBody(c.req.raw));
  const user = c.get('user');
  const { existingConversationId, history } = await loadConversationAndHistory(c.env, {
    userId: user?.id,
    conversationId: input.conversationId,
    clientHistory: input.history,
  });

  const userMessageAt = nowIso();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const writeEvent = (event: string, payload: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
      };

      try {
        writeEvent('meta', { conversationId: existingConversationId });

        const result = await askCricketAI(c.env, {
          prompt: input.message,
          history,
          matchId: input.matchId,
          userId: user?.id,
          abortSignal: c.req.raw.signal,
          onToolStart: (tool) => writeEvent('tool', { tool }),
          onDelta: (text) => writeEvent('delta', { text }),
        });

        if (result.errorCode && result.groundingStatus !== 'quota_unavailable') {
          writeEvent('error', {
            error: result.error || result.answer,
            groundingStatus: result.groundingStatus,
            errorCode: result.errorCode,
            conversationId: existingConversationId,
          });
          controller.close();
          return;
        }

        const conversationId = await persistCompletedTurn(c.env, {
          userId: user?.id,
          existingConversationId,
          matchId: input.matchId,
          userMessage: input.message,
          userMessageAt,
          result,
        });

        writeEvent('done', {
          answer: result.answer,
          citations: result.citations,
          toolsUsed: result.toolsUsed,
          provider: result.provider,
          model: result.model,
          groundingStatus: result.groundingStatus,
          groundingNote: result.groundingNote,
          asOfSeq: result.asOfSeq ?? null,
          conversationId,
        });
      } catch {
        writeEvent('error', { error: 'Stream interrupted', conversationId: existingConversationId });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
});
