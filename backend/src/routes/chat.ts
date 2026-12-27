import { Router } from 'express';
import { z } from 'zod';
import { ModerationStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { eventBus } from '../lib/pubsub.js';
import { requireAuth } from '../middleware/auth.js';
import { chatRateLimitMiddleware } from '../middleware/rateLimit.js';
import { moderateChatMessage } from '../services/aiService.js';
import { HttpError } from '../middleware/errorHandler.js';

export const chatRouter = Router();

const chatSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(400, 'Message must be 400 characters or fewer'),
});

chatRouter.get('/matches/:id/chat', async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
    if (!match) throw new HttpError(404, 'Match not found');

    const messages = await prisma.chatMessage.findMany({
      where: {
        matchId,
        moderationStatus: ModerationStatus.allowed,
      },
      orderBy: { createdAt: 'desc' },
      take: 80,
      select: {
        id: true,
        matchId: true,
        userId: true,
        userName: true,
        content: true,
        createdAt: true,
      },
    });

    res.json({ messages: messages.reverse() });
  } catch (err) {
    next(err);
  }
});

chatRouter.post(
  '/matches/:id/chat',
  requireAuth,
  chatRateLimitMiddleware,
  async (req, res, next) => {
    try {
      const matchId = String(req.params.id);
      const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
      if (!match) throw new HttpError(404, 'Match not found');

      const input = chatSchema.parse(req.body);

      // Moderate BEFORE persisting as allowed or broadcasting.
      const moderation = await moderateChatMessage(input.content);

      if (!moderation.allowed) {
        // Record blocked audit entry (never broadcast to room).
        await prisma.chatMessage.create({
          data: {
            matchId,
            userId: req.user!.id,
            userName: req.user!.name,
            content: input.content,
            moderationStatus: ModerationStatus.blocked,
            moderationReason: moderation.reason ?? 'Blocked by moderation policy',
          },
        });

        await prisma.matchEvent.create({
          data: {
            matchId,
            type: 'chat_blocked',
            severity: 'warn',
            message: `Blocked message from ${req.user!.email} (${moderation.provider})`,
          },
        });

        res.status(422).json({
          error: moderation.reason || 'Message blocked by moderation policy',
          blocked: true,
        });
        return;
      }

      const saved = await prisma.chatMessage.create({
        data: {
          matchId,
          userId: req.user!.id,
          userName: req.user!.name,
          content: input.content,
          moderationStatus: ModerationStatus.allowed,
        },
        select: {
          id: true,
          matchId: true,
          userId: true,
          userName: true,
          content: true,
          createdAt: true,
        },
      });

      await eventBus.publish({
        type: 'chat',
        matchId,
        data: {
          id: saved.id,
          matchId: saved.matchId,
          userId: saved.userId,
          userName: saved.userName,
          content: saved.content,
          createdAt: saved.createdAt.toISOString(),
        },
      });

      res.status(201).json({ message: saved });
    } catch (err) {
      next(err);
    }
  }
);
