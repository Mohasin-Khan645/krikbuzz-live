import { Router } from 'express';
import { Role } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { cacheGet, cacheSet } from '../lib/cache.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { HttpError } from '../middleware/errorHandler.js';
import { formatOvers } from '../services/cricketEngine.js';
import { getCricketDataProvider } from '../providers/index.js';

export const seriesRouter = Router();

const seriesQuerySchema = z.object({
  category: z.string().max(40).optional(),
  status: z.enum(['upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed']).optional(),
  popular: z.enum(['true', 'false']).optional(),
  q: z.string().max(120).optional(),
});

seriesRouter.get('/series', async (req, res, next) => {
  try {
    const query = seriesQuerySchema.parse(req.query);
    const cacheKey = `series:list:${JSON.stringify(query)}`;
    const cached = await cacheGet<unknown[]>(cacheKey);
    if (cached) {
      res.json({ series: cached });
      return;
    }

    const rows = await prisma.series.findMany({
      where: {
        ...(query.category && query.category !== 'all' ? { category: query.category } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.popular === 'true' ? { isPopular: true } : {}),
        ...(query.q?.trim()
          ? {
              OR: [
                { name: { contains: query.q.trim(), mode: 'insensitive' } },
                { shortName: { contains: query.q.trim(), mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        _count: { select: { matches: true, standings: true } },
      },
      orderBy: [{ isPopular: 'desc' }, { status: 'asc' }, { startDate: 'desc' }],
    });

    const data = rows.map((s) => ({
      id: s.id,
      name: s.name,
      shortName: s.shortName,
      category: s.category,
      format: s.format,
      status: s.status,
      isPopular: s.isPopular,
      isDemo: s.isDemo,
      startDate: s.startDate?.toISOString() ?? null,
      endDate: s.endDate?.toISOString() ?? null,
      matchCount: s._count.matches,
      hasStandings: s._count.standings > 0,
      lastSyncedAt: s.lastSyncedAt?.toISOString() ?? null,
    }));

    await cacheSet(cacheKey, data, 10);
    res.json({ series: data });
  } catch (err) {
    next(err);
  }
});

seriesRouter.get('/series/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const row = await prisma.series.findUnique({
      where: { id },
      include: {
        matches: {
          include: { innings: { orderBy: { inningsNumber: 'asc' } } },
          orderBy: [{ status: 'asc' }, { scheduledAt: 'asc' }],
        },
        standings: {
          include: { team: true },
          orderBy: [{ groupName: 'asc' }, { position: 'asc' }],
        },
      },
    });
    if (!row) throw new HttpError(404, 'Series not found');

    res.json({
      series: {
        id: row.id,
        name: row.name,
        shortName: row.shortName,
        category: row.category,
        format: row.format,
        status: row.status,
        isPopular: row.isPopular,
        isDemo: row.isDemo,
        startDate: row.startDate?.toISOString() ?? null,
        endDate: row.endDate?.toISOString() ?? null,
        lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
        matches: [...row.matches]
          .sort((a, b) => {
            const rank = (s: string) => (s === 'live' ? 0 : s === 'upcoming' ? 1 : s === 'completed' ? 2 : 3);
            const diff = rank(a.status) - rank(b.status);
            if (diff !== 0) return diff;
            if (a.status === 'upcoming') {
              return (a.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER);
            }
            const tA = (a.scheduledAt ?? a.completedAt ?? a.updatedAt).getTime();
            const tB = (b.scheduledAt ?? b.completedAt ?? b.updatedAt).getTime();
            return tB - tA;
          })
          .map((m) => {
          const activeInn = m.innings.find((i) => i.inningsNumber === m.currentInnings) ?? m.innings[0];
          const meta = (m.metadata as { statusText?: string; scoreSummary?: Array<{ inningLabel: string; runs: number; wickets: number; overs: number }> } | null) ?? {};
          const summaryScore =
            !activeInn && meta.scoreSummary && meta.scoreSummary.length > 0
              ? meta.scoreSummary[meta.scoreSummary.length - 1]
              : null;
          const sourceType =
            m.isDemo || m.providerName === 'demo-simulator'
              ? 'SIMULATED_DEMO'
              : m.providerName === 'cricketdata' || m.providerName === 'cricapi'
                ? 'CRICKETDATA'
                : 'ADMIN_MANAGED';
          return {
            id: m.id,
            title: m.title,
            matchNumber: m.matchNumber,
            venue: m.venue,
            format: m.format,
            status: m.status,
            statusText: meta.statusText ?? m.resultText ?? null,
            isDemo: m.isDemo,
            sourceType,
            providerAttribution: sourceType === 'CRICKETDATA' ? 'CricketData.org' : null,
            scheduledAt: m.scheduledAt?.toISOString() ?? null,
            resultText: m.resultText,
            teamA: { name: m.teamAName, short: m.teamAShort, flag: m.teamAFlag },
            teamB: { name: m.teamBName, short: m.teamBShort, flag: m.teamBFlag },
            liveScore: activeInn
              ? `${activeInn.battingTeam} ${activeInn.totalRuns}/${activeInn.wickets} (${formatOvers(activeInn.legalBalls)})`
              : summaryScore
                ? `${summaryScore.inningLabel}: ${summaryScore.runs}/${summaryScore.wickets} (${summaryScore.overs})`
                : null,
          };
        }),
        standings: row.standings.map((st) => ({
          id: st.id,
          groupName: st.groupName,
          position: st.position,
          team: {
            id: st.team.id,
            name: st.team.name,
            shortName: st.team.shortName,
            flagCode: st.team.flagCode,
          },
          played: st.played,
          won: st.won,
          lost: st.lost,
          tied: st.tied,
          noResult: st.noResult,
          points: st.points,
          netRunRate: st.netRunRate,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

seriesRouter.get('/series/:id/standings', async (req, res, next) => {
  try {
    const seriesId = String(req.params.id);
    const exists = await prisma.series.findUnique({ where: { id: seriesId }, select: { id: true } });
    if (!exists) throw new HttpError(404, 'Series not found');

    const standings = await prisma.standing.findMany({
      where: { seriesId },
      include: { team: true },
      orderBy: [{ groupName: 'asc' }, { position: 'asc' }],
    });

    res.json({
      standings: standings.map((st) => ({
        groupName: st.groupName,
        position: st.position,
        team: {
          id: st.team.id,
          name: st.team.name,
          shortName: st.team.shortName,
          flagCode: st.team.flagCode,
        },
        played: st.played,
        won: st.won,
        lost: st.lost,
        tied: st.tied,
        noResult: st.noResult,
        points: st.points,
        netRunRate: st.netRunRate,
      })),
    });
  } catch (err) {
    next(err);
  }
});

seriesRouter.get('/teams', async (_req, res, next) => {
  try {
    const teams = await prisma.team.findMany({ orderBy: { name: 'asc' } });
    res.json({
      teams: teams.map((t) => ({
        id: t.id,
        name: t.name,
        shortName: t.shortName,
        flagCode: t.flagCode,
        country: t.country,
        isInternational: t.isInternational,
      })),
    });
  } catch (err) {
    next(err);
  }
});

seriesRouter.get('/providers/status', requireAuth, requireRole(Role.admin), async (_req, res, next) => {
  try {
    const provider = getCricketDataProvider().getStatus();
    const recentLogs = await prisma.providerSyncLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    res.json({
      provider,
      recentLogs,
    });
  } catch (err) {
    next(err);
  }
});
