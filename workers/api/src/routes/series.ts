import { Hono } from 'hono';
import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { createDb } from '../db/index.js';
import { innings, matches, providerSyncLogs, series, standings, teams } from '../db/schema.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getCricketDataProvider } from '../providers/index.js';
import { formatOvers } from '../services/cricketEngine.js';
import { resolveSourceType } from '../services/matchService.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import { HttpError } from '../utils/http.js';

export const seriesRouter = new Hono<AppEnv>();

const seriesQuerySchema = z.object({
  category: z.string().max(40).optional(),
  status: z.enum(['upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed']).optional(),
  popular: z.enum(['true', 'false']).optional(),
  q: z.string().max(120).optional(),
});

seriesRouter.get('/series', async (c) => {
  const query = seriesQuerySchema.parse(c.req.query());
  const cacheKey = `series:list:${JSON.stringify(query)}`;
  const cached = cacheGet<unknown[]>(cacheKey);
  if (cached) return c.json({ series: cached });

  const db = createDb(c.env.DB);
  const conds = [];
  if (query.category && query.category !== 'all') conds.push(eq(series.category, query.category));
  if (query.status) conds.push(eq(series.status, query.status));
  if (query.popular === 'true') conds.push(eq(series.isPopular, true));
  if (query.q?.trim()) {
    const pat = `%${query.q.trim().toLowerCase()}%`;
    conds.push(or(sql`LOWER(${series.name}) LIKE ${pat}`, sql`LOWER(${series.shortName}) LIKE ${pat}`)!);
  }

  const rows = await db
    .select()
    .from(series)
    .where(conds.length > 0 ? and(...conds) : undefined)
    .orderBy(desc(series.isPopular), asc(series.status), desc(series.startDate));

  const data = await Promise.all(
    rows.map(async (s) => {
      const [mc, sc] = await Promise.all([
        db.select({ cnt: sql<number>`COUNT(*)` }).from(matches).where(eq(matches.seriesId, s.id)),
        db.select({ cnt: sql<number>`COUNT(*)` }).from(standings).where(eq(standings.seriesId, s.id)),
      ]);
      return {
        id: s.id,
        name: s.name,
        shortName: s.shortName,
        category: s.category,
        format: s.format,
        status: s.status,
        isPopular: s.isPopular,
        isDemo: s.isDemo,
        startDate: s.startDate,
        endDate: s.endDate,
        matchCount: Number(mc[0]?.cnt ?? 0),
        hasStandings: Number(sc[0]?.cnt ?? 0) > 0,
        lastSyncedAt: s.lastSyncedAt,
      };
    })
  );

  cacheSet(cacheKey, data, 10);
  return c.json({ series: data });
});

seriesRouter.get('/series/:id', async (c) => {
  const id = c.req.param('id');
  const db = createDb(c.env.DB);
  const row = (await db.select().from(series).where(eq(series.id, id)).limit(1))[0];
  if (!row) throw new HttpError(404, 'Series not found');

  const [sMatches, sStandings] = await Promise.all([
    db.select().from(matches).where(eq(matches.seriesId, id)).orderBy(asc(matches.status), asc(matches.scheduledAt)),
    db
      .select({ st: standings, team: teams })
      .from(standings)
      .innerJoin(teams, eq(teams.id, standings.teamId))
      .where(eq(standings.seriesId, id))
      .orderBy(asc(standings.groupName), asc(standings.position)),
  ]);

  const rank = (s: string) => (s === 'live' ? 0 : s === 'upcoming' ? 1 : s === 'completed' ? 2 : 3);
  const sortedMatches = [...sMatches].sort((a, b) => {
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    if (a.status === 'upcoming') {
      const sA = a.scheduledAt ? Date.parse(a.scheduledAt) : Number.MAX_SAFE_INTEGER;
      const sB = b.scheduledAt ? Date.parse(b.scheduledAt) : Number.MAX_SAFE_INTEGER;
      return sA - sB;
    }
    const tA = Date.parse(a.scheduledAt ?? a.completedAt ?? a.updatedAt) || 0;
    const tB = Date.parse(b.scheduledAt ?? b.completedAt ?? b.updatedAt) || 0;
    return tB - tA;
  });

  const enrichedMatches = await Promise.all(
    sortedMatches.map(async (m) => {
      const mInnings = await db
        .select()
        .from(innings)
        .where(eq(innings.matchId, m.id))
        .orderBy(asc(innings.inningsNumber));
      const activeInn = mInnings.find((i) => i.inningsNumber === m.currentInnings) ?? mInnings[0];
      let meta: { statusText?: string; scoreSummary?: Array<{ inningLabel: string; runs: number; wickets: number; overs: number }> } = {};
      if (m.metadata) {
        if (typeof m.metadata === 'object') {
          meta = m.metadata as typeof meta;
        } else if (typeof m.metadata === 'string') {
          try {
            meta = JSON.parse(m.metadata) as typeof meta;
          } catch {
            meta = {};
          }
        }
      }
      const summaryScore =
        !activeInn && meta.scoreSummary && meta.scoreSummary.length > 0
          ? meta.scoreSummary[meta.scoreSummary.length - 1]
          : null;
      const sourceType = resolveSourceType(m);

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
        scheduledAt: m.scheduledAt,
        resultText: m.resultText,
        teamA: { name: m.teamAName, short: m.teamAShort, flag: m.teamAFlag },
        teamB: { name: m.teamBName, short: m.teamBShort, flag: m.teamBFlag },
        liveScore: activeInn
          ? `${activeInn.battingTeam} ${activeInn.totalRuns}/${activeInn.wickets} (${formatOvers(activeInn.legalBalls)})`
          : summaryScore
            ? `${summaryScore.inningLabel}: ${summaryScore.runs}/${summaryScore.wickets} (${summaryScore.overs})`
            : null,
      };
    })
  );

  return c.json({
    series: {
      id: row.id,
      name: row.name,
      shortName: row.shortName,
      category: row.category,
      format: row.format,
      status: row.status,
      isPopular: row.isPopular,
      isDemo: row.isDemo,
      startDate: row.startDate,
      endDate: row.endDate,
      lastSyncedAt: row.lastSyncedAt,
      matches: enrichedMatches,
      standings: sStandings.map(({ st, team }) => ({
        id: st.id,
        groupName: st.groupName,
        position: st.position,
        team: { id: team.id, name: team.name, shortName: team.shortName, flagCode: team.flagCode },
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
});

seriesRouter.get('/series/:id/standings', async (c) => {
  const seriesId = c.req.param('id');
  const db = createDb(c.env.DB);
  const exists = await db.select({ id: series.id }).from(series).where(eq(series.id, seriesId)).limit(1);
  if (exists.length === 0) throw new HttpError(404, 'Series not found');

  const rows = await db
    .select({ st: standings, team: teams })
    .from(standings)
    .innerJoin(teams, eq(teams.id, standings.teamId))
    .where(eq(standings.seriesId, seriesId))
    .orderBy(asc(standings.groupName), asc(standings.position));

  return c.json({
    standings: rows.map(({ st, team }) => ({
      groupName: st.groupName,
      position: st.position,
      team: { id: team.id, name: team.name, shortName: team.shortName, flagCode: team.flagCode },
      played: st.played,
      won: st.won,
      lost: st.lost,
      tied: st.tied,
      noResult: st.noResult,
      points: st.points,
      netRunRate: st.netRunRate,
    })),
  });
});

seriesRouter.get('/teams', async (c) => {
  const db = createDb(c.env.DB);
  const rows = await db.select().from(teams).orderBy(asc(teams.name));
  return c.json({
    teams: rows.map((t) => ({
      id: t.id,
      name: t.name,
      shortName: t.shortName,
      flagCode: t.flagCode,
      country: t.country,
      isInternational: t.isInternational,
    })),
  });
});

seriesRouter.get('/providers/status', requireAuth, requireRole('admin'), async (c) => {
  const db = createDb(c.env.DB);
  const provider = getCricketDataProvider(c.env).getStatus();
  const recentLogs = await db
    .select()
    .from(providerSyncLogs)
    .orderBy(desc(providerSyncLogs.createdAt))
    .limit(10);
  return c.json({ provider, recentLogs });
});
