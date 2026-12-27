import { Router } from 'express';
import { ExtraType, Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { wsHub } from '../services/wsHub.js';
import { eventBus } from '../lib/pubsub.js';
import { env } from '../config/env.js';
import { recordManualDelivery } from '../services/simulatorCore.js';
import { getCricketDataProvider } from '../providers/index.js';
import { getProviderQuotaStatus } from '../lib/providerQuota.js';
import { runProviderSyncCycle, syncCurrentMatchesOnly } from '../services/syncService.js';
import { getAiTelemetry } from '../lib/aiBudget.js';

export const adminRouter = Router();

const manualDeliverySchema = z.object({
  striker: z.string().trim().min(1).max(80),
  nonStriker: z.string().trim().min(1).max(80),
  bowler: z.string().trim().min(1).max(80),
  runsOffBat: z.number().int().min(0).max(6),
  extraType: z.nativeEnum(ExtraType).default(ExtraType.none),
  extraRuns: z.number().int().min(0).max(6).default(0),
  isWicket: z.boolean().default(false),
  wicketType: z.enum(['bowled', 'caught', 'lbw', 'caught behind', 'stumped', 'run out', 'hit wicket']).nullable().optional(),
  expectedSeq: z.number().int().nonnegative().optional(),
});

adminRouter.use('/admin', requireAuth, requireRole(Role.admin));

adminRouter.get('/admin/overview', async (_req, res, next) => {
  try {
    const [matches, userCount, recentEvents, recentErrors, commentaryStats] = await Promise.all([
      prisma.match.findMany({
        include: { innings: { orderBy: { inningsNumber: 'asc' } } },
        orderBy: { updatedAt: 'desc' },
      }),
      prisma.user.count(),
      prisma.matchEvent.findMany({
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.matchEvent.findMany({
        where: { severity: { in: ['warn', 'error'] } },
        orderBy: { createdAt: 'desc' },
        take: 15,
      }),
      prisma.aICommentary.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const demoMatch = matches.find((m) => m.id === env.DEMO_MATCH_ID) ?? matches[0] ?? null;
    const latestBall = demoMatch
      ? await prisma.ball.findFirst({
          where: { matchId: demoMatch.id },
          orderBy: { seq: 'desc' },
          select: { seq: true, createdAt: true },
        })
      : null;

    const secondsSinceLastBall = latestBall
      ? Math.floor((Date.now() - latestBall.createdAt.getTime()) / 1000)
      : null;

    const simulatorHealthy =
      secondsSinceLastBall !== null && secondsSinceLastBall <= Math.max(15, (env.SIMULATOR_INTERVAL_MS / 1000) * 4);

    // Quick DB ping check
    await prisma.$queryRaw`SELECT 1`;

    res.json({
      system: {
        status: 'ok',
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        eventBusMode: eventBus.getMode(),
        aiConfigured: Boolean(env.GEMINI_API_KEY),
        aiModel: env.GEMINI_MODEL,
        simulatorIntervalMs: env.SIMULATOR_INTERVAL_MS,
      },
      simulator: {
        healthy: simulatorHealthy,
        secondsSinceLastBall,
        latestSeq: demoMatch?.currentSeq ?? 0,
        lastBallAt: latestBall?.createdAt?.toISOString() ?? null,
      },
      realtime: wsHub.getStats(),
      users: { total: userCount },
      matches: matches.map((m) => ({
        id: m.id,
        title: m.title,
        status: m.status,
        isDemo: m.isDemo,
        currentSeq: m.currentSeq,
        currentInnings: m.currentInnings,
        cycleCount: m.cycleCount,
        updatedAt: m.updatedAt.toISOString(),
      })),
      commentaryStats: commentaryStats.reduce<Record<string, number>>((acc, row) => {
        acc[row.status] = row._count._all;
        return acc;
      }, {}),
      recentEvents,
      recentErrors,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/admin/matches/:id/deliveries', async (req, res, next) => {
  try {
    const body = manualDeliverySchema.parse(req.body);
    const result = await recordManualDelivery(String(req.params.id), {
      ...body,
      actorEmail: req.user?.email,
    });
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/admin/ai', async (_req, res, next) => {
  try {
    const [telemetry, commentaryStats] = await Promise.all([
      getAiTelemetry(),
      prisma.aICommentary.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    res.json({
      ...telemetry,
      commentaryBreakdown: commentaryStats.reduce<Record<string, number>>((acc, row) => {
        acc[row.status] = row._count._all;
        return acc;
      }, {}),
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/admin/provider', async (_req, res, next) => {
  try {
    const provider = getCricketDataProvider();
    const status = provider.getStatus();
    const [quota, lastSuccess, lastError, providerMatches] = await Promise.all([
      getProviderQuotaStatus(provider.name === 'none' ? 'cricketdata' : provider.name),
      prisma.providerSyncLog.findFirst({
        where: { status: 'ok' },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.providerSyncLog.findFirst({
        where: { status: 'error' },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.match.findMany({
        where: { providerName: { in: ['cricketdata', 'cricapi'] } },
        select: { id: true, title: true, status: true, metadata: true },
        orderBy: { updatedAt: 'desc' },
        take: 50,
      }),
    ]);

    const bbbMatches = providerMatches.map((m) => ({
      id: m.id,
      title: m.title,
      status: m.status,
      bbbEnabled: Boolean((m.metadata as { bbbEnabled?: boolean } | null)?.bbbEnabled),
    }));

    res.json({
      provider: {
        name: status.name,
        enabled: status.configured,
        mode: env.CRICKET_SYNC_ENABLED ? 'auto+manual' : 'manual-only',
        syncIntervalMs: env.CRICKET_SYNC_INTERVAL_MS,
        reason: status.reason ?? null,
      },
      quota,
      lastSuccess: lastSuccess
        ? {
            syncType: lastSuccess.syncType,
            recordsProcessed: lastSuccess.recordsProcessed,
            durationMs: lastSuccess.durationMs,
            at: lastSuccess.createdAt.toISOString(),
          }
        : null,
      lastError: lastError
        ? {
            syncType: lastError.syncType,
            message: lastError.errorMessage,
            at: lastError.createdAt.toISOString(),
          }
        : null,
      matches: {
        total: bbbMatches.length,
        bbbEnabledCount: bbbMatches.filter((m) => m.bbbEnabled).length,
        items: bbbMatches.slice(0, 10),
      },
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/admin/provider/sync', async (req, res, next) => {
  try {
    const schema = z.object({
      scope: z.enum(['currentMatches', 'full']).optional().default('currentMatches'),
    });
    const { scope } = schema.parse(req.body ?? {});
    const provider = getCricketDataProvider();
    if (!provider.isConfigured()) {
      res.status(400).json({ error: provider.getStatus().reason || 'Provider is not configured.' });
      return;
    }

    const result =
      scope === 'full'
        ? await runProviderSyncCycle(provider)
        : await syncCurrentMatchesOnly(provider);

    await prisma.matchEvent.create({
      data: {
        matchId: env.DEMO_MATCH_ID,
        type: 'provider_sync',
        severity: result.status === 'error' ? 'error' : 'info',
        message: `Admin ${req.user?.email ?? 'unknown'} triggered ${scope} provider sync (${result.status}, ${result.processed} records).`,
      },
    }).catch(() => {});

    res.json({ scope, ...result });
  } catch (err) {
    next(err);
  }
});
