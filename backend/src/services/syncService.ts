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
import type { NormalizedMatchStatus } from './matchStatus.js';

function mapStatus(status: NormalizedMatchStatus): MatchStatus {
  if (status === 'upcoming') return MatchStatus.upcoming;
  if (status === 'completed') return MatchStatus.completed;
  if (status === 'abandoned') return MatchStatus.abandoned;
  if (status === 'cancelled') return MatchStatus.cancelled;
  if (status === 'postponed') return MatchStatus.postponed;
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
  return prisma.team.upsert({
    where: { shortName: team.shortName },
    update: {
      name: team.name,
      ...(team.flagCode !== undefined ? { flagCode: team.flagCode } : {}),
      ...(team.country !== undefined ? { country: team.country } : {}),
      ...(team.isInternational !== undefined ? { isInternational: team.isInternational } : {}),
      providerName,
      providerId: team.providerId,
    },
    create: {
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
  await upsertTeamFromDTO(providerName, dto.teamA);
  if (dto.teamB.shortName !== dto.teamA.shortName) {
    await upsertTeamFromDTO(providerName, dto.teamB);
  }

  let seriesId: string | null = null;
  if (dto.seriesProviderId) {
    const cleanSeriesName = dto.seriesName?.trim() || '';
    const existingSeries = await prisma.series.findUnique({
      where: { providerName_providerId: { providerName, providerId: dto.seriesProviderId } },
      select: { id: true, name: true },
    });
    if (existingSeries) {
      seriesId = existingSeries.id;
      if (cleanSeriesName && (/^\d{4}(?:-\d{2,4})?$/.test(existingSeries.name.trim()) || existingSeries.name === 'CricketData.org Feed')) {
        await prisma.series.update({
          where: { id: existingSeries.id },
          data: {
            name: cleanSeriesName,
            shortName: cleanSeriesName.slice(0, 28),
            lastSyncedAt: new Date(),
          },
        });
      }
    } else if (cleanSeriesName) {
      const createdSeries = await prisma.series.upsert({
        where: { providerName_providerId: { providerName, providerId: dto.seriesProviderId } },
        update: {
          name: cleanSeriesName,
          shortName: cleanSeriesName.slice(0, 28),
          lastSyncedAt: new Date(),
        },
        create: {
          name: cleanSeriesName,
          shortName: cleanSeriesName.slice(0, 28),
          category: dto.category,
          format: dto.format,
          status: dto.status === 'live' ? 'live' : dto.status === 'upcoming' ? 'upcoming' : 'completed',
          isPopular: false,
          isDemo: false,
          providerName,
          providerId: dto.seriesProviderId,
          lastSyncedAt: new Date(),
        },
        select: { id: true },
      });
      seriesId = createdSeries.id;
    }
  }

  const deterministicId = `${providerName}-${dto.providerId}`.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  const existing = await prisma.match.findUnique({
    where: { providerName_providerId: { providerName, providerId: dto.providerId } },
    select: { id: true, metadata: true, isDemo: true, startedAt: true, completedAt: true },
  });

  // Never overwrite simulated demo match metadata via external provider sync
  if (existing?.isDemo) {
    return prisma.match.findUniqueOrThrow({ where: { id: existing.id } });
  }

  const mappedStatus = mapStatus(dto.status);
  const existingMeta = (existing?.metadata as Record<string, unknown> | null) ?? {};
  const nextMeta: Record<string, unknown> = {
    ...existingMeta,
    sourceType: providerName === 'cricketdata' || providerName === 'cricapi' ? 'CRICKETDATA' : existingMeta.sourceType ?? 'ADMIN_MANAGED',
    bbbEnabled: dto.bbbEnabled ?? existingMeta.bbbEnabled ?? false,
    fantasyEnabled: dto.fantasyEnabled ?? existingMeta.fantasyEnabled ?? false,
    hasSquad: dto.hasSquad ?? existingMeta.hasSquad ?? false,
    ...(dto.statusText ? { statusText: dto.statusText } : {}),
    ...(dto.scoreSummary && dto.scoreSummary.length > 0 ? { scoreSummary: dto.scoreSummary } : {}),
  };

  const now = new Date();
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
    status: mappedStatus,
    scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
    startedAt: dto.startedAt
      ? new Date(dto.startedAt)
      : existing?.startedAt ?? (mappedStatus === MatchStatus.live ? now : null),
    completedAt: dto.completedAt
      ? new Date(dto.completedAt)
      : existing?.completedAt ?? null,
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
 * Quota-friendly discovery sync for automatic background execution.
 * Issues ONLY `currentMatches` + `matches` (2 API hits per cycle; cached 5m / 30m).
 * Keeps live matches, upcoming fixtures, and completed results fresh without wasting quota on series/scorecards.
 */
export async function syncDiscoveryMatches(
  overrideProvider?: CricketDataProvider
): Promise<{
  status: 'ok' | 'skipped' | 'error';
  processed: number;
  liveFetched: number;
  fixturesFetched: number;
  reason?: string;
}> {
  const provider = overrideProvider ?? getCricketDataProvider();
  if (!provider.isConfigured()) {
    return {
      status: 'skipped',
      processed: 0,
      liveFetched: 0,
      fixturesFetched: 0,
      reason: provider.getStatus().reason,
    };
  }

  const locked = await withDistributedLock('sync:lock:discovery', 60_000, async () => {
    const start = Date.now();
    const seen = new Set<string>();
    let liveFetched = 0;
    let fixturesFetched = 0;
    let errors: string[] = [];

    // 1. Live & recent matches
    try {
      const liveMatches = await provider.getLiveMatches();
      liveFetched = liveMatches.length;
      for (const lm of liveMatches) {
        await upsertMatchFromDTO(provider.name, lm);
        seen.add(lm.providerId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`currentMatches: ${msg}`);
      logger.error('Provider discovery sync failed for currentMatches', { provider: provider.name, err: msg });
    }

    // 2. Upcoming & scheduled fixtures (do not let one failure wipe out the other)
    try {
      const fixtures = await provider.getFixtures();
      fixturesFetched = fixtures.length;
      for (const fx of fixtures) {
        if (seen.has(fx.providerId)) continue;
        await upsertMatchFromDTO(provider.name, fx);
        seen.add(fx.providerId);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`matches: ${msg}`);
      logger.error('Provider discovery sync failed for fixtures', { provider: provider.name, err: msg });
    }

    await cacheDelPrefix('matches:');
    await cacheDelPrefix('series:');

    const status = seen.size > 0 ? 'ok' : errors.length > 0 ? 'error' : 'ok';
    await logSync({
      providerName: provider.name,
      syncType: 'discovery',
      status,
      recordsProcessed: seen.size,
      durationMs: Date.now() - start,
      errorMessage: errors.length > 0 ? errors.join(' | ') : undefined,
    });

    if (status === 'error') {
      throw new Error(errors.join(' | '));
    }

    return { processed: seen.size, liveFetched, fixturesFetched, reason: errors.length > 0 ? errors.join(' | ') : undefined };
  });

  if (!locked.acquired) {
    return {
      status: 'skipped',
      processed: 0,
      liveFetched: 0,
      fixturesFetched: 0,
      reason: 'Another worker holds the sync lock',
    };
  }
  return {
    status: 'ok',
    processed: locked.result?.processed ?? 0,
    liveFetched: locked.result?.liveFetched ?? 0,
    fixturesFetched: locked.result?.fixturesFetched ?? 0,
    reason: locked.result?.reason,
  };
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
