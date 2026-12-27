import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { pingRedis } from '../lib/cache.js';
import { eventBus } from '../lib/pubsub.js';
import { getCricketDataProvider } from '../providers/index.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

export const healthRouter = Router();

// Mandatory competition health contract
healthRouter.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Deep readiness check for orchestrators and monitoring
healthRouter.get('/health/ready', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const redis = await pingRedis();
    const provider = getCricketDataProvider().getStatus();
    res.json({
      status: 'ok',
      db: 'connected',
      redis,
      eventBusMode: eventBus.getMode(),
      aiConfigured: Boolean(env.GEMINI_API_KEY.trim()),
      provider,
      uptimeSeconds: Math.floor(process.uptime()),
    });
  } catch (err) {
    logger.error('Readiness check failed', { err: err instanceof Error ? err.message : String(err) });
    res.status(503).json({
      status: 'degraded',
      db: 'disconnected',
      error: 'Readiness check failed',
    });
  }
});
