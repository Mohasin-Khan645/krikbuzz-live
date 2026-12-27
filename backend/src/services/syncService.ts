import { ExtraType, InningsStatus, MatchStatus, type Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { eventBus } from '../lib/pubsub.js';
import { cacheDelPrefix, withDistributedLock } from '../lib/cache.js';
import { logger } from '../lib/logger.js';
import { serializeBall } from './matchService.js';
import { getCricketDataProvider } from '../providers/index.js';
import type {
  CricketDataProvider,
  ProviderBallDTO,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
} from '../providers/cricketDataProvider.js';

function mapStatus(status: 'upcoming' | 'live' | 'completed'): MatchStatus {
  if (status === 'upcoming') return MatchStatus.upcoming;
  if (status === 'completed') return MatchStatus.completed;
  return MatchStatus.live;
}

function mapExtraType(t: ProviderBallDTO['extraType']): ExtraType {
  if (t === 'wide') return ExtraType.wide;
  if (t === 'noball') return ExtraType.noball;
  if (t === 'bye') return ExtraType.bye;
  if (t === 'legbye') return ExtraType.legbye;
  return ExtraType.none;
}

async function logSync(params: {
  providerName: string;
  syncType: string;
  status: 'ok' | 'skipped' | 'error';
  recordsProcessed: number;
  durationMs: number;
  errorMessage?: string;
}) {
  await prisma.providerSyncLog
    .create({
      data: {
        providerName: params.providerName,
        syncType: params.syncType,
        status: params.status,
        recordsProcessed: params.recordsProcessed,
        durationMs: params.durationMs,
        errorMessage: params.errorMessage ?? null,
      },
    })
    .catch(() => {});
}

async function upsertSeriesFromDTO(providerName: string, dto: ProviderSeriesDTO) {
  return prisma.series.upsert({
    where: { providerName_providerId: { providerName, providerId: dto.providerId } },
    update: {
      name: dto.name,
      shortName: dto.shortName,
      category: dto.category,
      format: dto.format,
      startDate: dto.startDate ? new Date(dto.startDate) : null,
      endDate: dto.endDate ? new Date(dto.endDate) : null,
      status: dto.status,
      isPopular: Boolean(dto.isPopular),
      isDemo: false,
      lastSyncedAt: new Date(),
    },
    create: {
      name: dto.name,
      shortName: dto.shortName,
      category: dto.category,
      format: dto.format,
      startDate: dto.startDate ? new Date(dto.startDate) : null,
      endDate: dto.endDate ? new Date(dto.endDate) : null,
      status: dto.status,
      isPopular: Boolean(dto.isPopular),
      isDemo: false,
      providerName,
      providerId: dto.providerId,
      lastSyncedAt: new Date(),
    },
  });
}

async function upsertTeamFromDTO(
  providerName: string,
  team: { providerId: string; name: string; shortName: string; flagCode?: string; country?: string; isInternational?: boolean }
) {
  const existingByShort = await prisma.team.findUnique({ where: { shortName: team.shortName } });
  if (existingByShort) {
    return prisma.team.update({
      where: { id: existingByShort.id },
      data: {
        name: team.name,
        flagCode: team.flagCode ?? existingByShort.flagCode,
        country: team.country ?? existingByShort.country,
        isInternational: team.isInternational ?? existingByShort.isInternational,
        providerName,
        providerId: team.providerId,
      },
    });
  }
  return prisma.team.create({
    data: {
      name: team.name,
      shortName: team.shortName,
      flagCode: team.flagCode ?? '',
      country: team.country ?? null,
      isInternational: team.isInternational ?? true,
      providerName,
      providerId: team.providerId,
    },
  });
}

export type DataSourceType = 'CRICKETDATA' | 'ADMIN_MANAGED' | 'SIMULATED_DEMO';

export function deriveDataSourceType(match: { isDemo: boolean; providerName?: string | null }): DataSourceType {
  if (match.isDemo || match.providerName === 'demo-simulator') return 'SIMULATED_DEMO';
  if (match.providerName === 'cricketdata' || match.providerName === 'cricapi') return 'CRICKETDATA';
  return 'ADMIN_MANAGED';
}

export async function upsertMatchFromDTO(providerName: string, dto: ProviderMatchDTO) {
  await Promise.all([
    upsertTeamFromDTO(providerName, dto.teamA),
    upsertTeamFromDTO(providerName, dto.teamB),
  ]);

  let seriesId: string | null = null;
  if (dto.seriesProviderId) {
    const series = await prisma.series.findUnique({
      where: { providerName_providerId: { providerName, providerId: dto.seriesProviderId } },
      select: { id: true },
    });
    seriesId = series?.id ?? null;
  }

  const deterministicId = `${providerName}-${dto.providerId}`.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  const existing = await prisma.match.findUnique({
    where: { providerName_providerId: { providerName, providerId: dto.providerId } },
    select: { id: true, metadata: true, isDemo: true },
  });

  // Never overwrite simulated demo match metadata via external provider sync
  if (existing?.isDemo) {
    return prisma.match.findUniqueOrThrow({ where: { id: existing.id } });
  }

  const existingMeta = (existing?.metadata as Record<string, unknown> | null) ?? {};
  const nextMeta: Record<string, unknown> = {
    ...existingMeta,
    sourceType: providerName === 'cricketdata' || providerName === 'cricapi' ? 'CRICKETDATA' : existingMeta.sourceType ?? 'ADMIN_MANAGED',
    bbbEnabled: dto.bbbEnabled ?? existingMeta.bbbEnabled ?? false,
    fantasyEnabled: dto.fantasyEnabled ?? existingMeta.fantasyEnabled ?? false,
    hasSquad: dto.hasSquad ?? existingMeta.hasSquad ?? false,
    ...(dto.scoreSummary && dto.scoreSummary.length > 0 ? { scoreSummary: dto.scoreSummary } : {}),
  };

  const data: Prisma.MatchUncheckedCreateInput = {
    id: existing?.id ?? deterministicId,
    title: dto.title,
    seriesId,
    seriesName: dto.seriesName,
    category: dto.category,
    matchNumber: dto.matchNumber ?? null,
    venue: dto.venue,
    format: dto.format,
    oversLimit: dto.oversLimit,
    isDemo: false,
    status: mapStatus(dto.status),
    scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
    startedAt: dto.startedAt ? new Date(dto.startedAt) : null,
    completedAt: dto.completedAt ? new Date(dto.completedAt) : null,
    teamAName: dto.teamA.name,
    teamAShort: dto.teamA.shortName,
    teamAFlag: dto.teamA.flagCode ?? dto.teamA.shortName.slice(0, 2),
    teamBName: dto.teamB.name,
    teamBShort: dto.teamB.shortName,
    teamBFlag: dto.teamB.flagCode ?? dto.teamB.shortName.slice(0, 2),
    tossWinner: dto.tossWinner ?? 'TBD',
    tossDecision: dto.tossDecision ?? 'TBD',
    resultText: dto.resultText ?? null,
    targetRuns: dto.targetRuns ?? null,
    providerName,
    providerId: dto.providerId,
    metadata: nextMeta as Prisma.InputJsonValue,
    lastSyncedAt: new Date(),
  };

  if (existing) {
    return prisma.match.update({
      where: { id: existing.id },
      data: {
        ...data,
        id: undefined,
      },
    });
  }

  return prisma.match.create({ data });
}

/**
 * Ingests ball commentary entries for a specific match with strict duplicate prevention.
 * Publishes each newly committed ball to its isolated match WebSocket room.
 */
export async function ingestProviderBalls(matchId: string, balls: ProviderBallDTO[]): Promise<number> {
  if (balls.length === 0) return 0;

  const sorted = [...balls].sort((a, b) => a.seq - b.seq);
  let inserted = 0;

  for (const dto of sorted) {
    const exists = await prisma.ball.findUnique({
      where: { matchId_seq: { matchId, seq: dto.seq } },
      select: { id: true },
    });
    if (exists) continue;

    const innings = await prisma.innings.upsert({
      where: { matchId_inningsNumber: { matchId, inningsNumber: dto.inningsNumber } },
      update: {
        totalRuns: dto.scoreAfter,
        wickets: dto.wicketsAfter,
        legalBalls: dto.legalBallsAfter,
      },
      create: {
        matchId,
        inningsNumber: dto.inningsNumber,
        battingTeam: dto.battingTeamShort,
        bowlingTeam: dto.bowlingTeamShort,
        totalRuns: dto.scoreAfter,
        wickets: dto.wicketsAfter,
        legalBalls: dto.legalBallsAfter,
        status: InningsStatus.active,
      },
    });

    const ball = await prisma.ball.create({
      data: {
        matchId,
        inningsId: innings.id,
        inningsNumber: dto.inningsNumber,
        seq: dto.seq,
        overNumber: dto.overNumber,
        ballInOver: dto.ballInOver,
        isLegal: dto.isLegal,
        batterName: dto.batterName,
        nonStrikerName: dto.nonStrikerName,
        bowlerName: dto.bowlerName,
        runsOffBat: dto.runsOffBat,
        extraRuns: dto.extraRuns,
        extraType: mapExtraType(dto.extraType),
        totalRuns: dto.totalRuns,
        isBoundary: dto.isBoundary,
        isWicket: dto.isWicket,
        wicketType: dto.wicketType ?? null,
        dismissedBatter: dto.dismissedBatter ?? null,
        scoreAfter: dto.scoreAfter,
        wicketsAfter: dto.wicketsAfter,
        legalBallsAfter: dto.legalBallsAfter,
        shortCommentary: dto.shortCommentary,
        createdAt: dto.timestamp ? new Date(dto.timestamp) : new Date(),
      },
      include: { aiCommentary: true },
    });

    await prisma.match.update({
      where: { id: matchId },
      data: {
        currentSeq: Math.max(dto.seq, 0),
        currentInnings: dto.inningsNumber,
        lastSyncedAt: new Date(),
      },
    });

    await eventBus.publish({
      type: 'ball',
      seq: ball.seq,
      matchId,
      data: serializeBall(ball),
    });

    inserted += 1;
  }

  if (inserted > 0) {
    await cacheDelPrefix('matches:');
    await cacheDelPrefix(`match:${matchId}`);
  }
  return inserted;
}

export async function upsertStandingsFromDTO(providerName: string, seriesId: string, rows: ProviderStandingDTO[]) {
  let count = 0;
  for (const row of rows) {
    const team = await upsertTeamFromDTO(providerName, row.team);
    await prisma.standing.upsert({
      where: { seriesId_teamId_groupName: { seriesId, teamId: team.id, groupName: row.groupName } },
      update: {
        played: row.played,
        won: row.won,
        lost: row.lost,
        tied: row.tied,
        noResult: row.noResult,
        points: row.points,
        netRunRate: row.netRunRate,
        position: row.position,
      },
      create: {
        seriesId,
        teamId: team.id,
        groupName: row.groupName,
        played: row.played,
        won: row.won,
        lost: row.lost,
        tied: row.tied,
        noResult: row.noResult,
        points: row.points,
        netRunRate: row.netRunRate,
        position: row.position,
      },
    });
    count += 1;
  }
  return count;
}

/**
 * Conservative quota-friendly sync for automatic background execution.
 * Issues ONLY `currentMatches` (1 API hit per cycle — safe for 100 hits/day free tier)
 * and never creates fake delivery events from summary scores.
 */
export async function syncCurrentMatchesOnly(
  overrideProvider?: CricketDataProvider
): Promise<{ status: 'ok' | 'skipped' | 'error'; processed: number; reason?: string }> {
  const provider = overrideProvider ?? getCricketDataProvider();
  if (!provider.isConfigured()) {
    return {
      status: 'skipped',
      processed: 0,
      reason: provider.getStatus().reason,
    };
  }

  const locked = await withDistributedLock('sync:lock:currentMatches', 60_000, async () => {
    const start = Date.now();
    let processed = 0;

    try {
      const liveMatches = await provider.getLiveMatches();
      for (const lm of liveMatches) {
        await upsertMatchFromDTO(provider.name, lm);
        processed += 1;
      }

      await cacheDelPrefix('matches:');
      await logSync({
        providerName: provider.name,
        syncType: 'currentMatches',
        status: 'ok',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
      });
      return processed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Provider currentMatches sync failed', { provider: provider.name, err: msg });
      await logSync({
        providerName: provider.name,
        syncType: 'currentMatches',
        status: 'error',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
        errorMessage: msg,
      });
      throw err;
    }
  });

  if (!locked.acquired) {
    return { status: 'skipped', processed: 0, reason: 'Another worker holds the sync lock' };
  }
  return { status: 'ok', processed: locked.result ?? 0 };
}

/**
 * Full provider synchronization cycle protected by a Redis distributed lock
 * so multiple instances never duplicate synchronization work.
 */
export async function runProviderSyncCycle(
  overrideProvider?: CricketDataProvider
): Promise<{ status: 'ok' | 'skipped' | 'error'; processed: number; reason?: string }> {
  const provider = overrideProvider ?? getCricketDataProvider();
  if (!provider.isConfigured()) {
    return {
      status: 'skipped',
      processed: 0,
      reason: provider.getStatus().reason,
    };
  }

  const locked = await withDistributedLock('sync:lock:full', 60_000, async () => {
    const start = Date.now();
    let processed = 0;

    try {
      // 1. Series
      const seriesList = await provider.getSeries();
      for (const s of seriesList) {
        const saved = await upsertSeriesFromDTO(provider.name, s);
        processed += 1;
        const standings = await provider.getSeriesStandings(s.providerId);
        if (standings.length > 0) {
          processed += await upsertStandingsFromDTO(provider.name, saved.id, standings);
        }
      }

      // 2. Fixtures & Upcoming / Completed
      const fixtures = await provider.getFixtures();
      for (const m of fixtures) {
        await upsertMatchFromDTO(provider.name, m);
        processed += 1;
      }

      // 3. Live Matches & Commentary (ONLY request match_bbb when bbbEnabled === true)
      const liveMatches = await provider.getLiveMatches();
      for (const lm of liveMatches) {
        const savedMatch = await upsertMatchFromDTO(provider.name, lm);
        if (lm.bbbEnabled === true) {
          const balls = await provider.getMatchCommentary(lm.providerId, savedMatch.currentSeq);
          processed += await ingestProviderBalls(savedMatch.id, balls);
        }
      }

      await cacheDelPrefix('matches:');
      await cacheDelPrefix('series:');

      await logSync({
        providerName: provider.name,
        syncType: 'full',
        status: 'ok',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
      });

      return processed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('Provider sync cycle failed', { provider: provider.name, err: msg });
      await logSync({
        providerName: provider.name,
        syncType: 'full',
        status: 'error',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
        errorMessage: msg,
      });
      throw err;
    }
  });

  if (!locked.acquired) {
    return { status: 'skipped', processed: 0, reason: 'Another worker holds the sync lock' };
  }
  return { status: 'ok', processed: locked.result ?? 0 };
}
