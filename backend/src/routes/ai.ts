import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { optionalAuth, requireAuth } from '../middleware/auth.js';
import { aiRateLimitMiddleware } from '../middleware/rateLimit.js';
import { HttpError } from '../middleware/errorHandler.js';
import {
  askCricketAI,
  getGeminiConfigStatus,
  type ConversationTurn,
} from '../services/aiService.js';
import { getAiTelemetry } from '../lib/aiBudget.js';

export const aiRouter = Router();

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

/** Public non-secret Gemini configuration status (NEVER includes API key). */
aiRouter.get('/ai/status', async (_req, res) => {
  const status = getGeminiConfigStatus();
  const telemetry = await getAiTelemetry();
  res.json({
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

/** List authenticated user's own AI conversations only. */
aiRouter.get('/ai/conversations', requireAuth, async (req, res, next) => {
  try {
    const conversations = await prisma.aiConversation.findMany({
      where: { userId: req.user!.id },
      orderBy: { updatedAt: 'desc' },
      take: 30,
      select: {
        id: true,
        title: true,
        matchId: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { messages: true } },
      },
    });
    res.json({
      conversations: conversations.map((c) => ({
        id: c.id,
        title: c.title,
        matchId: c.matchId,
        messageCount: c._count.messages,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

/** Create a new isolated conversation for the authenticated user. */
aiRouter.post('/ai/conversations', requireAuth, async (req, res, next) => {
  try {
    const body = createConversationSchema.parse(req.body ?? {});
    const created = await prisma.aiConversation.create({
      data: {
        userId: req.user!.id,
        title: body.title ?? 'New Cricket Chat',
        matchId: body.matchId ?? null,
      },
      select: {
        id: true,
        title: true,
        matchId: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    res.status(201).json({ conversation: created });
  } catch (err) {
    next(err);
  }
});

/** Fetch messages for a single conversation — strictly enforced user ownership. */
aiRouter.get('/ai/conversations/:id', requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const conv = await prisma.aiConversation.findUnique({
      where: { id },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          take: 100,
        },
      },
    });
    if (!conv || conv.userId !== req.user!.id) {
      throw new HttpError(404, 'Conversation not found');
    }
    res.json({
      conversation: {
        id: conv.id,
        title: conv.title,
        matchId: conv.matchId,
        createdAt: conv.createdAt.toISOString(),
        updatedAt: conv.updatedAt.toISOString(),
        messages: conv.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          citations: m.citations ?? [],
          toolsUsed: m.toolsUsed ?? [],
          provider: m.provider,
          groundingStatus: m.groundingStatus,
          asOfSeq: m.asOfSeq,
          createdAt: m.createdAt.toISOString(),
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

/** Delete a conversation — strictly enforced user ownership. */
aiRouter.delete('/ai/conversations/:id', requireAuth, async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const conv = await prisma.aiConversation.findUnique({
      where: { id },
      select: { id: true, userId: true },
    });
    if (!conv || conv.userId !== req.user!.id) {
      throw new HttpError(404, 'Conversation not found');
    }
    await prisma.aiConversation.delete({ where: { id } });
    res.json({ deleted: true, id });
  } catch (err) {
    next(err);
  }
});

async function resolveConversationAndHistory(params: {
  userId?: string;
  conversationId?: string;
  matchId?: string;
  message: string;
  clientHistory?: ConversationTurn[];
}): Promise<{ conversationId: string | null; history: ConversationTurn[] }> {
  if (!params.userId) {
    return {
      conversationId: null,
      history: (params.clientHistory ?? []).slice(-MAX_HISTORY_TURNS),
    };
  }

  let convId = params.conversationId ?? null;
  if (convId) {
    const existing = await prisma.aiConversation.findUnique({
      where: { id: convId },
      select: { id: true, userId: true },
    });
    if (!existing || existing.userId !== params.userId) {
      throw new HttpError(404, 'Conversation not found');
    }
    const dbMessages = await prisma.aiMessage.findMany({
      where: { conversationId: convId },
      orderBy: { createdAt: 'desc' },
      take: MAX_HISTORY_TURNS,
      select: { role: true, content: true },
    });
    return {
      conversationId: convId,
      history: dbMessages
        .reverse()
        .map((m) => ({
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.content,
        })),
    };
  }

  const created = await prisma.aiConversation.create({
    data: {
      userId: params.userId,
      title: deriveTitle(params.message),
      matchId: params.matchId ?? null,
    },
    select: { id: true },
  });
  return { conversationId: created.id, history: [] };
}

/** Standard JSON conversational endpoint */
aiRouter.post('/ai/chat', optionalAuth, aiRateLimitMiddleware, async (req, res, next) => {
  try {
    const input = aiChatSchema.parse(req.body);
    const { conversationId, history } = await resolveConversationAndHistory({
      userId: req.user?.id,
      conversationId: input.conversationId,
      matchId: input.matchId,
      message: input.message,
      clientHistory: input.history,
    });

    if (conversationId) {
      await prisma.aiMessage.create({
        data: {
          conversationId,
          role: 'user',
          content: input.message,
        },
      });
    }

    const result = await askCricketAI({
      prompt: input.message,
      history,
      matchId: input.matchId,
      userId: req.user?.id,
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
      res.status(status).json({
        error: result.error || result.answer,
        groundingStatus: result.groundingStatus,
        errorCode: result.errorCode,
        conversationId,
      });
      return;
    }

    if (conversationId) {
      await prisma.aiMessage.create({
        data: {
          conversationId,
          role: 'assistant',
          content: result.answer,
          citations: result.citations as unknown as object,
          toolsUsed: result.toolsUsed as unknown as object,
          provider: result.provider,
          groundingStatus: result.groundingStatus,
          asOfSeq: result.asOfSeq ?? null,
        },
      });
      await prisma.aiConversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      });
    }

    res.json({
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
  } catch (err) {
    next(err);
  }
});

/** Server-Sent Events (SSE) streaming conversational endpoint */
aiRouter.post('/ai/chat/stream', optionalAuth, aiRateLimitMiddleware, async (req, res, next) => {
  try {
    const input = aiChatSchema.parse(req.body);
    const { conversationId, history } = await resolveConversationAndHistory({
      userId: req.user?.id,
      conversationId: input.conversationId,
      matchId: input.matchId,
      message: input.message,
      clientHistory: input.history,
    });

    if (conversationId) {
      await prisma.aiMessage.create({
        data: {
          conversationId,
          role: 'user',
          content: input.message,
        },
      });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });

    const writeEvent = (event: string, payload: unknown) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    writeEvent('meta', { conversationId });

    const result = await askCricketAI({
      prompt: input.message,
      history,
      matchId: input.matchId,
      userId: req.user?.id,
      abortSignal: controller.signal,
      onToolStart: (tool) => writeEvent('tool', { tool }),
      onDelta: (text) => writeEvent('delta', { text }),
    });

    if (result.errorCode && result.groundingStatus !== 'quota_unavailable') {
      writeEvent('error', {
        error: result.error || result.answer,
        groundingStatus: result.groundingStatus,
        errorCode: result.errorCode,
        conversationId,
      });
      res.end();
      return;
    }

    if (conversationId) {
      await prisma.aiMessage.create({
        data: {
          conversationId,
          role: 'assistant',
          content: result.answer,
          citations: result.citations as unknown as object,
          toolsUsed: result.toolsUsed as unknown as object,
          provider: result.provider,
          groundingStatus: result.groundingStatus,
          asOfSeq: result.asOfSeq ?? null,
        },
      });
      await prisma.aiConversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      });
    }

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
    res.end();
  } catch (err) {
    if (!res.headersSent) {
      next(err);
      return;
    }
    res.write(`event: error\ndata: ${JSON.stringify({ error: 'Stream interrupted' })}\n\n`);
    res.end();
  }
});
