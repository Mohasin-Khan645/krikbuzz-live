import { Router } from 'express';
import { ExtraType, InningsStatus, MatchStatus, Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { cacheDelPrefix } from '../lib/cache.js';
import { HttpError } from '../middleware/errorHandler.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { wsHub } from '../services/wsHub.js';
import { eventBus } from '../lib/pubsub.js';
import { env } from '../config/env.js';
import { recordManualDelivery } from '../services/simulatorCore.js';
import { getCricketDataProvider } from '../providers/index.js';
import { getProviderQuotaStatus } from '../lib/providerQuota.js';
import { runProviderSyncCycle, syncCurrentMatchesOnly, syncDiscoveryMatches } from '../services/syncService.js';
import { getAiTelemetry } from '../lib/aiBudget.js';

export const adminRouter = Router();

const createFixtureSchema = z.object({
  title: z.string().trim().min(3).max(160).optional(),
  teamAName: z.string().trim().min(2).max(80),
  teamAShort: z.string().trim().min(2).max(6),
  teamBName: z.string().trim().min(2).max(80),
  teamBShort: z.string().trim().min(2).max(6),
  venue: z.string().trim().min(2).max(120).default('Venue TBA'),
  seriesName: z.string().trim().min(2).max(120).default('Krikbuzz Live Fixtures'),
  category: z.enum(['international', 'league', 'domestic']).default('international'),
  format: z.enum(['T20', 'ODI', 'Test', 'T10']).default('T20'),
  oversLimit: z.coerce.number().int().min(1).max(90).default(20),
  matchNumber: z.string().trim().max(40).optional(),
  scheduledAt: z.string().datetime({ offset: true }),
  tossWinner: z.string().trim().max(80).optional(),
  tossDecision: z.enum(['bat', 'bowl', 'TBD']).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed']),
  resultText: z.string().trim().max(200).nullable().optional(),
  tossWinner: z.string().trim().max(80).optional(),
  tossDecision: z.enum(['bat', 'bowl', 'TBD']).optional(),
  battingFirstShort: z.string().trim().max(6).optional(),
});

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
        providerName: m.providerName,
        sourceType: m.isDemo || m.providerName === 'demo-simulator'
          ? 'SIMULATED_DEMO'
          : m.providerName === 'cricketdata' || m.providerName === 'cricapi'
            ? 'CRICKETDATA'
            : 'ADMIN_MANAGED',
        teamAShort: m.teamAShort,
        teamBShort: m.teamBShort,
        scheduledAt: m.scheduledAt?.toISOString() ?? null,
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

adminRouter.post('/admin/matches', async (req, res, next) => {
  try {
    const body = createFixtureSchema.parse(req.body);
    const teamAShort = body.teamAShort.toUpperCase();
    const teamBShort = body.teamBShort.toUpperCase();
    if (teamAShort === teamBShort) {
      throw new HttpError(400, 'Participating teams must be different.');
    }

    const scheduledDate = new Date(body.scheduledAt);
    if (Number.isNaN(scheduledDate.getTime())) {
      throw new HttpError(400, 'Invalid scheduledAt timestamp.');
    }

    const slug = `${teamAShort}-vs-${teamBShort}-${scheduledDate.getTime()}`
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-');
    const id = `admin-${slug}`;
    const title = body.title || `${body.teamAName} vs ${body.teamBName}`;

    await Promise.all([
      prisma.team.upsert({
        where: { shortName: teamAShort },
        update: {},
        create: {
          name: body.teamAName,
          shortName: teamAShort,
          flagCode: '',
          isInternational: body.category === 'international',
          providerName: 'admin',
          providerId: teamAShort.toLowerCase(),
        },
      }),
      prisma.team.upsert({
        where: { shortName: teamBShort },
        update: {},
        create: {
          name: body.teamBName,
          shortName: teamBShort,
          flagCode: '',
          isInternational: body.category === 'international',
          providerName: 'admin',
          providerId: teamBShort.toLowerCase(),
        },
      }),
    ]);

    const match = await prisma.match.create({
      data: {
        id,
        title,
        seriesName: body.seriesName,
        category: body.category,
        matchNumber: body.matchNumber ?? null,
        venue: body.venue,
        format: body.format,
        oversLimit: body.oversLimit,
        isDemo: false,
        status: MatchStatus.upcoming,
        scheduledAt: scheduledDate,
        teamAName: body.teamAName,
        teamAShort,
        teamAFlag: '',
        teamBName: body.teamBName,
        teamBShort,
        teamBFlag: '',
        tossWinner: body.tossWinner || 'TBD',
        tossDecision: body.tossDecision || 'TBD',
        providerName: 'admin',
        providerId: slug,
        metadata: {
          sourceType: 'ADMIN_MANAGED',
          statusText: 'Scheduled',
        },
      },
    });

    await prisma.matchEvent.create({
      data: {
        matchId: match.id,
        type: 'fixture_created',
        severity: 'info',
        message: `Admin ${req.user?.email ?? 'unknown'} created upcoming fixture ${match.title}.`,
      },
    }).catch(() => {});

    await cacheDelPrefix('matches:');
    res.status(201).json({ match });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/admin/matches/:id/status', async (req, res, next) => {
  try {
    const matchId = String(req.params.id);
    const body = updateStatusSchema.parse(req.body);

    const existing = await prisma.match.findUnique({
      where: { id: matchId },
      include: { innings: { orderBy: { inningsNumber: 'asc' } } },
    });
    if (!existing) {
      throw new HttpError(404, 'Match not found');
    }

    const nextStatus = body.status as MatchStatus;
    const now = new Date();
    const existingMeta = (existing.metadata as Record<string, unknown> | null) ?? {};
    const statusText =
      body.resultText !== undefined
        ? body.resultText ?? body.status
        : nextStatus === MatchStatus.live
          ? 'In progress'
          : nextStatus === MatchStatus.upcoming
            ? 'Scheduled'
            : nextStatus;

    const updated = await prisma.$transaction(async (tx) => {
      if (nextStatus === MatchStatus.live && existing.innings.length === 0) {
        const battingFirst =
          body.battingFirstShort?.toUpperCase() === existing.teamBShort
            ? existing.teamBShort
            : existing.teamAShort;
        const bowlingFirst = battingFirst === existing.teamAShort ? existing.teamBShort : existing.teamAShort;
        await tx.innings.upsert({
          where: { matchId_inningsNumber: { matchId, inningsNumber: 1 } },
          update: {},
          create: {
            matchId,
            inningsNumber: 1,
            battingTeam: battingFirst,
            bowlingTeam: bowlingFirst,
            status: InningsStatus.active,
          },
        });
      }

      return tx.match.update({
        where: { id: matchId },
        data: {
          status: nextStatus,
          startedAt: nextStatus === MatchStatus.live ? existing.startedAt ?? now : existing.startedAt,
          completedAt:
            nextStatus === MatchStatus.completed ||
            nextStatus === MatchStatus.abandoned ||
            nextStatus === MatchStatus.cancelled
              ? existing.completedAt ?? now
              : existing.completedAt,
          ...(body.tossWinner !== undefined ? { tossWinner: body.tossWinner } : {}),
          ...(body.tossDecision !== undefined ? { tossDecision: body.tossDecision } : {}),
          ...(body.resultText !== undefined ? { resultText: body.resultText } : {}),
          metadata: {
            ...existingMeta,
            statusText,
          },
        },
      });
    });

    await prisma.matchEvent.create({
      data: {
        matchId,
        type: 'match_status_change',
        severity: 'info',
        message: `Admin ${req.user?.email ?? 'unknown'} changed ${existing.title} status ${existing.status} -> ${nextStatus}.`,
      },
    }).catch(() => {});

    await cacheDelPrefix('matches:');
    await cacheDelPrefix('series:');
    res.json({ match: updated });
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
      scope: z.enum(['currentMatches', 'discovery', 'full']).optional().default('discovery'),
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
        : scope === 'currentMatches'
          ? await syncCurrentMatchesOnly(provider)
          : await syncDiscoveryMatches(provider);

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
