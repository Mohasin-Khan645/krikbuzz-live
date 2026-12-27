import { Type, type FunctionDeclaration } from '@google/genai';
import { MatchStatus } from '@prisma/client';
import { z } from 'zod';
import { cacheGet, cacheSet } from '../lib/cache.js';
import { prisma } from '../lib/prisma.js';
import { formatOvers } from './cricketEngine.js';
import { getMatchDetail, listMatches } from './matchService.js';

export interface ToolResultEnvelope {
  tool: string;
  source: string;
  dataTimestamp: string;
  coverageNote?: string;
  data: unknown;
  error?: string;
}

export interface ToolExecutionContext {
  activeMatchId?: string;
  userId?: string;
  includeDemo?: boolean;
}

export const CRICKET_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'searchMatches',
    description: 'Search Krikbuzz stored matches by status (live, upcoming, completed), category, team name/code, series, date (YYYY-MM-DD), or keyword. Excludes simulated demo matches unless includeDemo=true.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        status: { type: Type.STRING, description: 'live | upcoming | completed' },
        category: { type: Type.STRING, description: 'international | league | domestic' },
        team: { type: Type.STRING, description: 'Team name or short code, e.g. IND or India' },
        q: { type: Type.STRING, description: 'Keyword search across title, venue, teams, series' },
        date: { type: Type.STRING, description: 'Optional UTC date filter YYYY-MM-DD' },
        includeDemo: { type: Type.BOOLEAN, description: 'Include simulated demo matches (default false)' },
        limit: { type: Type.INTEGER, description: 'Max matches to return (1-20)' },
      },
    },
  },
  {
    name: 'getMatchDetails',
    description: 'Get metadata, venue, toss, format, status, teams, result, and source attribution for a specific Krikbuzz match ID.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
      },
    },
  },
  {
    name: 'getLiveScore',
    description: 'Get the current score, wickets, overs, run rate, required run rate, target, current batters/bowler, and latest delivery for a Krikbuzz match.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
      },
    },
  },
  {
    name: 'getMatchScorecard',
    description: 'Get the full innings batting scorecard, bowling figures, extras, partnerships, and fall of wickets for a Krikbuzz match.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
        inningsNumber: { type: Type.INTEGER, description: 'Optional specific innings number (1 or 2)' },
      },
    },
  },
  {
    name: 'getPlayerProfile',
    description: 'Look up a player profile in the Krikbuzz database and appearances in stored match deliveries.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        playerName: { type: Type.STRING, description: 'Full or partial player name' },
      },
      required: ['playerName'],
    },
  },
  {
    name: 'getPlayerCareerStats',
    description: 'Aggregate batting and bowling stats for a player from Krikbuzz stored match deliveries (note: only reflects Krikbuzz local database, NOT complete international career history).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        playerName: { type: Type.STRING, description: 'Full or partial player name' },
        format: { type: Type.STRING, description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['playerName'],
    },
  },
  {
    name: 'comparePlayers',
    description: 'Compare two players side-by-side using Krikbuzz stored match deliveries for the same format/scope.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        playerA: { type: Type.STRING, description: 'First player name' },
        playerB: { type: Type.STRING, description: 'Second player name' },
        format: { type: Type.STRING, description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['playerA', 'playerB'],
    },
  },
  {
    name: 'getSeriesDetails',
    description: 'Get series/tournament details, fixtures, and results stored in Krikbuzz.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        seriesId: { type: Type.STRING, description: 'Optional exact series ID' },
        q: { type: Type.STRING, description: 'Optional series name search keyword' },
      },
    },
  },
  {
    name: 'getTournamentStandings',
    description: 'Get the stored points table / team standings for a Krikbuzz series.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        seriesId: { type: Type.STRING, description: 'Series ID' },
      },
      required: ['seriesId'],
    },
  },
  {
    name: 'getTopRunScorers',
    description: 'Aggregate top run scorers from Krikbuzz stored deliveries, optionally filtered by matchId, seriesId, format, or year.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Optional match ID filter' },
        seriesId: { type: Type.STRING, description: 'Optional series ID filter' },
        format: { type: Type.STRING, description: 'Optional format filter: T20, ODI, Test' },
        year: { type: Type.INTEGER, description: 'Optional year filter (e.g. 2026)' },
        limit: { type: Type.INTEGER, description: 'Number of players to return (1-20)' },
      },
    },
  },
  {
    name: 'getTopWicketTakers',
    description: 'Aggregate top wicket takers from Krikbuzz stored deliveries, optionally filtered by matchId, seriesId, format, or year.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Optional match ID filter' },
        seriesId: { type: Type.STRING, description: 'Optional series ID filter' },
        format: { type: Type.STRING, description: 'Optional format filter: T20, ODI, Test' },
        year: { type: Type.INTEGER, description: 'Optional year filter (e.g. 2026)' },
        limit: { type: Type.INTEGER, description: 'Number of players to return (1-20)' },
      },
    },
  },
  {
    name: 'getTeamStatistics',
    description: 'Summarize stored match counts, wins/losses, and recent results for a team in Krikbuzz.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        team: { type: Type.STRING, description: 'Team name or short code' },
        format: { type: Type.STRING, description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['team'],
    },
  },
  {
    name: 'getRecentCommentary',
    description: 'Get recent ball-by-ball deliveries and commentary for a Krikbuzz match.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        matchId: { type: Type.STRING, description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
        limit: { type: Type.INTEGER, description: 'Number of recent deliveries (1-30)' },
      },
    },
  },
];

const searchMatchesArgs = z.object({
  status: z.enum(['live', 'upcoming', 'completed']).optional(),
  category: z.string().max(40).optional(),
  team: z.string().max(80).optional(),
  q: z.string().max(120).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  includeDemo: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const matchIdArgs = z.object({
  matchId: z.string().min(1).max(120).optional(),
});

const scorecardArgs = z.object({
  matchId: z.string().min(1).max(120).optional(),
  inningsNumber: z.number().int().min(1).max(4).optional(),
});

const playerNameArgs = z.object({
  playerName: z.string().trim().min(2).max(100),
});

const playerStatsArgs = z.object({
  playerName: z.string().trim().min(2).max(100),
  format: z.string().trim().max(20).optional(),
});

const comparePlayersArgs = z.object({
  playerA: z.string().trim().min(2).max(100),
  playerB: z.string().trim().min(2).max(100),
  format: z.string().trim().max(20).optional(),
});

const seriesDetailsArgs = z.object({
  seriesId: z.string().trim().min(1).max(120).optional(),
  q: z.string().trim().min(1).max(120).optional(),
});

const standingsArgs = z.object({
  seriesId: z.string().trim().min(1).max(120),
});

const leaderboardArgs = z.object({
  matchId: z.string().trim().min(1).max(120).optional(),
  seriesId: z.string().trim().min(1).max(120).optional(),
  format: z.string().trim().max(20).optional(),
  year: z.number().int().min(1900).max(2100).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const teamStatsArgs = z.object({
  team: z.string().trim().min(2).max(100),
  format: z.string().trim().max(20).optional(),
});

const commentaryArgs = z.object({
  matchId: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

const NON_BOWLER_WICKETS = new Set(['run out', 'runout', 'retired hurt', 'obstructing the field', 'timed out']);

async function aggregateStoredPlayerStats(playerName: string, format?: string) {
  const matchWhere = format ? { format: { equals: format, mode: 'insensitive' as const } } : {};
  const balls = await prisma.ball.findMany({
    where: {
      match: matchWhere,
      OR: [
        { batterName: { contains: playerName, mode: 'insensitive' } },
        { bowlerName: { contains: playerName, mode: 'insensitive' } },
      ],
    },
    include: {
      match: {
        select: { id: true, format: true, isDemo: true, seriesName: true, title: true },
      },
    },
    take: 5000,
    orderBy: { createdAt: 'asc' },
  });

  const lower = playerName.toLowerCase();
  const matchesSeen = new Set<string>();
  let runs = 0;
  let ballsFaced = 0;
  let fours = 0;
  let sixes = 0;
  let dismissals = 0;

  let bowlLegalBalls = 0;
  let bowlRunsConceded = 0;
  let wickets = 0;

  for (const b of balls) {
    matchesSeen.add(b.matchId);
    if (b.batterName.toLowerCase().includes(lower)) {
      runs += b.runsOffBat;
      if (b.extraType !== 'wide') ballsFaced += 1;
      if (b.runsOffBat === 4 && b.isBoundary) fours += 1;
      if (b.runsOffBat === 6 && b.isBoundary) sixes += 1;
      if (b.isWicket && (b.dismissedBatter ?? b.batterName).toLowerCase().includes(lower)) {
        dismissals += 1;
      }
    }
    if (b.bowlerName.toLowerCase().includes(lower)) {
      if (b.isLegal) bowlLegalBalls += 1;
      if (b.extraType !== 'bye' && b.extraType !== 'legbye') {
        bowlRunsConceded += b.runsOffBat + b.extraRuns;
      }
      if (b.isWicket && b.extraType !== 'noball' && !NON_BOWLER_WICKETS.has((b.wicketType ?? '').toLowerCase())) {
        wickets += 1;
      }
    }
  }

  return {
    query: playerName,
    formatFilter: format ?? 'ALL',
    matchesFoundInLocalDb: matchesSeen.size,
    deliveriesAnalyzed: balls.length,
    includesSimulatedDemo: balls.some((b) => b.match.isDemo),
    batting: {
      runs,
      ballsFaced,
      fours,
      sixes,
      dismissals,
      average: dismissals > 0 ? Number((runs / dismissals).toFixed(2)) : null,
      strikeRate: ballsFaced > 0 ? Number(((runs * 100) / ballsFaced).toFixed(2)) : null,
    },
    bowling: {
      overs: formatOvers(bowlLegalBalls),
      legalBalls: bowlLegalBalls,
      runsConceded: bowlRunsConceded,
      wickets,
      economy: bowlLegalBalls > 0 ? Number(((bowlRunsConceded * 6) / bowlLegalBalls).toFixed(2)) : null,
      average: wickets > 0 ? Number((bowlRunsConceded / wickets).toFixed(2)) : null,
    },
  };
}

function resolveMatchId(explicit: string | undefined, ctx: ToolExecutionContext): string | null {
  return explicit?.trim() || ctx.activeMatchId || null;
}

export async function executeCricketTool(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: ToolExecutionContext = {}
): Promise<ToolResultEnvelope> {
  const now = new Date().toISOString();
  const args = rawArgs ?? {};
  const cacheKey = `aitool:${toolName}:${JSON.stringify({ args, matchId: ctx.activeMatchId ?? null })}`;

  const cached = await cacheGet<ToolResultEnvelope>(cacheKey);
  if (cached) return cached;

  try {
    let envelope: ToolResultEnvelope;

    switch (toolName) {
      case 'searchMatches': {
        const parsed = searchMatchesArgs.parse(args);
        const rows = await listMatches({
          status: parsed.status,
          category: parsed.category,
          team: parsed.team,
          q: parsed.q,
          date: parsed.date,
          limit: parsed.limit ?? 12,
        });
        const includeDemo = parsed.includeDemo ?? ctx.includeDemo ?? false;
        const filtered = includeDemo
          ? rows
          : rows.filter((m) => !m.isDemo && m.sourceType !== 'SIMULATED_DEMO');
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres',
          dataTimestamp: now,
          coverageNote: includeDemo
            ? 'Includes simulated demo matches where present.'
            : 'Excludes simulated demo matches; reflects stored Krikbuzz & synced CricketData matches.',
          data: filtered.map((m) => ({
            id: m.id,
            title: m.title,
            seriesName: m.seriesName,
            format: m.format,
            status: m.status,
            venue: m.venue,
            teamA: m.teamA.name,
            teamB: m.teamB.name,
            liveScore: m.liveScore,
            resultText: m.resultText,
            sourceType: m.sourceType,
            scheduledAt: m.scheduledAt,
          })),
        };
        break;
      }

      case 'getMatchDetails': {
        const parsed = matchIdArgs.parse(args);
        const matchId = resolveMatchId(parsed.matchId, ctx);
        if (!matchId) {
          return { tool: toolName, source: 'krikbuzz-postgres', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(matchId);
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-postgres' : 'krikbuzz-postgres',
          dataTimestamp: detail.updatedAt,
          coverageNote: detail.isDemo ? 'Simulated demo match.' : undefined,
          data: {
            id: detail.id,
            title: detail.title,
            seriesName: detail.seriesName,
            format: detail.format,
            oversLimit: detail.oversLimit,
            status: detail.status,
            venue: detail.venue,
            teamA: detail.teamA,
            teamB: detail.teamB,
            tossWinner: detail.tossWinner,
            tossDecision: detail.tossDecision,
            resultText: detail.resultText,
            sourceType: detail.sourceType,
            bbbEnabled: detail.bbbEnabled,
            totalBallsStored: detail.totalBallsStored,
            scoreSummary: detail.scoreSummary,
          },
        };
        break;
      }

      case 'getLiveScore': {
        const parsed = matchIdArgs.parse(args);
        const matchId = resolveMatchId(parsed.matchId, ctx);
        if (!matchId) {
          return { tool: toolName, source: 'krikbuzz-postgres', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(matchId);
        const current = detail.scorecards.find((s) => s.inningsNumber === detail.currentInnings) ?? detail.scorecards[0] ?? null;
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-postgres' : 'krikbuzz-postgres',
          dataTimestamp: detail.updatedAt,
          coverageNote: detail.isDemo ? 'Simulated demo match.' : detail.totalBallsStored === 0 ? 'Ball-by-ball deliveries not stored; showing summary score if available.' : undefined,
          data: {
            matchId: detail.id,
            title: detail.title,
            status: detail.status,
            currentInnings: detail.currentInnings,
            targetRuns: detail.targetRuns,
            requiredRunRate: detail.requiredRunRate,
            resultText: detail.resultText,
            currentScore: current ? `${current.battingTeam} ${current.totalRuns}/${current.wickets} (${current.overs} ov)` : null,
            runRate: current?.runRate ?? null,
            extras: current?.extras.total ?? null,
            activeState: detail.activeState,
            latestBall: detail.latestBall,
            scoreSummary: detail.scoreSummary,
          },
        };
        break;
      }

      case 'getMatchScorecard': {
        const parsed = scorecardArgs.parse(args);
        const matchId = resolveMatchId(parsed.matchId, ctx);
        if (!matchId) {
          return { tool: toolName, source: 'krikbuzz-postgres', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(matchId);
        const scorecards = parsed.inningsNumber
          ? detail.scorecards.filter((s) => s.inningsNumber === parsed.inningsNumber)
          : detail.scorecards;
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-postgres' : 'krikbuzz-postgres',
          dataTimestamp: detail.updatedAt,
          coverageNote: detail.isDemo ? 'Simulated demo match.' : detail.totalBallsStored === 0 ? 'Detailed ball-by-ball scorecard is not stored locally for this match.' : undefined,
          data: {
            matchId: detail.id,
            title: detail.title,
            status: detail.status,
            scorecards: scorecards.map((sc) => ({
              inningsNumber: sc.inningsNumber,
              battingTeam: sc.battingTeam,
              bowlingTeam: sc.bowlingTeam,
              score: `${sc.totalRuns}/${sc.wickets} (${sc.overs})`,
              runRate: sc.runRate,
              extras: sc.extras,
              batting: sc.batting,
              bowling: sc.bowling,
              partnerships: sc.partnerships.slice(-6),
              fallOfWickets: sc.fallOfWickets,
            })),
            scoreSummary: detail.scoreSummary,
          },
        };
        break;
      }

      case 'getPlayerProfile': {
        const parsed = playerNameArgs.parse(args);
        const players = await prisma.player.findMany({
          where: { name: { contains: parsed.playerName, mode: 'insensitive' } },
          include: { team: { select: { name: true, shortName: true } } },
          take: 5,
        });
        const appearances = await prisma.ball.findMany({
          where: {
            OR: [
              { batterName: { contains: parsed.playerName, mode: 'insensitive' } },
              { bowlerName: { contains: parsed.playerName, mode: 'insensitive' } },
            ],
          },
          select: { batterName: true, bowlerName: true, matchId: true },
          take: 100,
        });
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres',
          dataTimestamp: now,
          coverageNote:
            players.length === 0 && appearances.length === 0
              ? 'Player not found in Krikbuzz local database; external career profile data requires Search grounding.'
              : 'Profile derived from Krikbuzz stored player directory and local match appearances only.',
          data: {
            directoryMatches: players.map((p) => ({
              id: p.id,
              name: p.name,
              role: p.role,
              battingStyle: p.battingStyle,
              bowlingStyle: p.bowlingStyle,
              team: p.team?.name ?? null,
            })),
            localAppearanceMatches: [...new Set(appearances.map((a) => a.matchId))],
          },
        };
        break;
      }

      case 'getPlayerCareerStats': {
        const parsed = playerStatsArgs.parse(args);
        const stats = await aggregateStoredPlayerStats(parsed.playerName, parsed.format);
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres-balls',
          dataTimestamp: now,
          coverageNote:
            stats.deliveriesAnalyzed === 0
              ? 'No deliveries for this player in Krikbuzz local database. Full career statistics are NOT stored locally.'
              : 'LOCAL DATABASE COVERAGE ONLY: Figures aggregate stored Krikbuzz deliveries, NOT full international or IPL career statistics.',
          data: stats,
        };
        break;
      }

      case 'comparePlayers': {
        const parsed = comparePlayersArgs.parse(args);
        const [a, b] = await Promise.all([
          aggregateStoredPlayerStats(parsed.playerA, parsed.format),
          aggregateStoredPlayerStats(parsed.playerB, parsed.format),
        ]);
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres-balls',
          dataTimestamp: now,
          coverageNote:
            'LOCAL DATABASE COVERAGE ONLY: Compares players strictly across stored Krikbuzz deliveries in the requested format. Complete international career stats are not stored locally.',
          data: { format: parsed.format ?? 'ALL', playerA: a, playerB: b },
        };
        break;
      }

      case 'getSeriesDetails': {
        const parsed = seriesDetailsArgs.parse(args);
        if (parsed.seriesId) {
          const s = await prisma.series.findUnique({
            where: { id: parsed.seriesId },
            include: {
              matches: {
                select: { id: true, title: true, status: true, format: true, resultText: true, scheduledAt: true, isDemo: true },
                orderBy: { scheduledAt: 'asc' },
                take: 25,
              },
            },
          });
          envelope = {
            tool: toolName,
            source: 'krikbuzz-postgres',
            dataTimestamp: now,
            data: s,
            error: s ? undefined : 'Series not found',
          };
        } else {
          const rows = await prisma.series.findMany({
            where: {
              isDemo: false,
              ...(parsed.q
                ? {
                    OR: [
                      { name: { contains: parsed.q, mode: 'insensitive' } },
                      { shortName: { contains: parsed.q, mode: 'insensitive' } },
                    ],
                  }
                : {}),
            },
            include: { _count: { select: { matches: true, standings: true } } },
            take: 15,
            orderBy: { updatedAt: 'desc' },
          });
          envelope = {
            tool: toolName,
            source: 'krikbuzz-postgres',
            dataTimestamp: now,
            data: rows.map((r) => ({
              id: r.id,
              name: r.name,
              shortName: r.shortName,
              category: r.category,
              format: r.format,
              status: r.status,
              matchCount: r._count.matches,
              hasStandings: r._count.standings > 0,
            })),
          };
        }
        break;
      }

      case 'getTournamentStandings': {
        const parsed = standingsArgs.parse(args);
        const standings = await prisma.standing.findMany({
          where: { seriesId: parsed.seriesId },
          include: { team: { select: { name: true, shortName: true } } },
          orderBy: [{ groupName: 'asc' }, { position: 'asc' }],
        });
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres',
          dataTimestamp: now,
          coverageNote: standings.length === 0 ? 'No standings stored for this series.' : undefined,
          data: standings.map((s) => ({
            group: s.groupName,
            position: s.position,
            team: s.team.name,
            played: s.played,
            won: s.won,
            lost: s.lost,
            tied: s.tied,
            noResult: s.noResult,
            points: s.points,
            netRunRate: s.netRunRate,
          })),
        };
        break;
      }

      case 'getTopRunScorers': {
        const parsed = leaderboardArgs.parse(args);
        const matchWhere: Record<string, unknown> = {};
        if (parsed.matchId) matchWhere.id = parsed.matchId;
        if (parsed.seriesId) matchWhere.seriesId = parsed.seriesId;
        if (parsed.format) matchWhere.format = { equals: parsed.format, mode: 'insensitive' };
        if (!parsed.matchId) matchWhere.isDemo = false;

        const yearFilter = parsed.year
          ? {
              gte: new Date(`${parsed.year}-01-01T00:00:00.000Z`),
              lte: new Date(`${parsed.year}-12-31T23:59:59.999Z`),
            }
          : undefined;

        const balls = await prisma.ball.findMany({
          where: {
            match: matchWhere,
            ...(yearFilter ? { createdAt: yearFilter } : {}),
          },
          select: { batterName: true, runsOffBat: true, extraType: true, isBoundary: true, matchId: true },
          take: 10000,
        });

        const stats = new Map<string, { name: string; runs: number; balls: number; fours: number; sixes: number; matches: Set<string> }>();
        for (const b of balls) {
          const cur = stats.get(b.batterName) ?? { name: b.batterName, runs: 0, balls: 0, fours: 0, sixes: 0, matches: new Set() };
          cur.runs += b.runsOffBat;
          if (b.extraType !== 'wide') cur.balls += 1;
          if (b.runsOffBat === 4 && b.isBoundary) cur.fours += 1;
          if (b.runsOffBat === 6 && b.isBoundary) cur.sixes += 1;
          cur.matches.add(b.matchId);
          stats.set(b.batterName, cur);
        }

        const leaders = Array.from(stats.values())
          .sort((a, b) => b.runs - a.runs || a.balls - b.balls)
          .slice(0, parsed.limit ?? 10)
          .map((p) => ({
            name: p.name,
            runs: p.runs,
            balls: p.balls,
            fours: p.fours,
            sixes: p.sixes,
            strikeRate: p.balls > 0 ? Number(((p.runs * 100) / p.balls).toFixed(2)) : 0,
            matches: p.matches.size,
          }));

        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres-balls',
          dataTimestamp: now,
          coverageNote:
            leaders.length === 0
              ? 'No matching ball-by-ball records stored in Krikbuzz for this filter. International/historical leaderboards are NOT stored locally.'
              : 'Aggregated strictly from stored Krikbuzz ball-by-ball records; does NOT represent complete global international cricket totals.',
          data: { filter: parsed, deliveriesAnalyzed: balls.length, leaders },
        };
        break;
      }

      case 'getTopWicketTakers': {
        const parsed = leaderboardArgs.parse(args);
        const matchWhere: Record<string, unknown> = {};
        if (parsed.matchId) matchWhere.id = parsed.matchId;
        if (parsed.seriesId) matchWhere.seriesId = parsed.seriesId;
        if (parsed.format) matchWhere.format = { equals: parsed.format, mode: 'insensitive' };
        if (!parsed.matchId) matchWhere.isDemo = false;

        const yearFilter = parsed.year
          ? {
              gte: new Date(`${parsed.year}-01-01T00:00:00.000Z`),
              lte: new Date(`${parsed.year}-12-31T23:59:59.999Z`),
            }
          : undefined;

        const balls = await prisma.ball.findMany({
          where: {
            match: matchWhere,
            ...(yearFilter ? { createdAt: yearFilter } : {}),
          },
          select: { bowlerName: true, isWicket: true, wicketType: true, extraType: true, isLegal: true, runsOffBat: true, extraRuns: true, matchId: true },
          take: 10000,
        });

        const stats = new Map<string, { name: string; wickets: number; legalBalls: number; runs: number; matches: Set<string> }>();
        for (const b of balls) {
          const cur = stats.get(b.bowlerName) ?? { name: b.bowlerName, wickets: 0, legalBalls: 0, runs: 0, matches: new Set() };
          if (b.isLegal) cur.legalBalls += 1;
          if (b.extraType !== 'bye' && b.extraType !== 'legbye') cur.runs += b.runsOffBat + b.extraRuns;
          if (b.isWicket && b.extraType !== 'noball' && !NON_BOWLER_WICKETS.has((b.wicketType ?? '').toLowerCase())) {
            cur.wickets += 1;
          }
          cur.matches.add(b.matchId);
          stats.set(b.bowlerName, cur);
        }

        const leaders = Array.from(stats.values())
          .sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)
          .slice(0, parsed.limit ?? 10)
          .map((p) => ({
            name: p.name,
            wickets: p.wickets,
            overs: formatOvers(p.legalBalls),
            runs: p.runs,
            economy: p.legalBalls > 0 ? Number(((p.runs * 6) / p.legalBalls).toFixed(2)) : 0,
            matches: p.matches.size,
          }));

        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres-balls',
          dataTimestamp: now,
          coverageNote:
            leaders.length === 0
              ? 'No matching ball-by-ball records stored in Krikbuzz for this filter. International/historical leaderboards are NOT stored locally.'
              : 'Aggregated strictly from stored Krikbuzz ball-by-ball records; does NOT represent complete global international cricket totals.',
          data: { filter: parsed, deliveriesAnalyzed: balls.length, leaders },
        };
        break;
      }

      case 'getTeamStatistics': {
        const parsed = teamStatsArgs.parse(args);
        const matches = await prisma.match.findMany({
          where: {
            isDemo: false,
            ...(parsed.format ? { format: { equals: parsed.format, mode: 'insensitive' } } : {}),
            OR: [
              { teamAShort: { equals: parsed.team, mode: 'insensitive' } },
              { teamBShort: { equals: parsed.team, mode: 'insensitive' } },
              { teamAName: { contains: parsed.team, mode: 'insensitive' } },
              { teamBName: { contains: parsed.team, mode: 'insensitive' } },
            ],
          },
          select: {
            id: true,
            title: true,
            status: true,
            format: true,
            resultText: true,
            scheduledAt: true,
            teamAName: true,
            teamBName: true,
          },
          orderBy: { scheduledAt: 'desc' },
          take: 50,
        });

        const lower = parsed.team.toLowerCase();
        const completed = matches.filter((m) => m.status === MatchStatus.completed);
        const wins = completed.filter((m) => (m.resultText ?? '').toLowerCase().includes(`${lower} won`)).length;

        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres',
          dataTimestamp: now,
          coverageNote: 'Reflects matches stored/synced in Krikbuzz only; does not represent all-time international records.',
          data: {
            teamQuery: parsed.team,
            format: parsed.format ?? 'ALL',
            matchesStored: matches.length,
            completed: completed.length,
            live: matches.filter((m) => m.status === MatchStatus.live).length,
            upcoming: matches.filter((m) => m.status === MatchStatus.upcoming).length,
            winsMatchedInResultText: wins,
            recentMatches: matches.slice(0, 8),
          },
        };
        break;
      }

      case 'getRecentCommentary': {
        const parsed = commentaryArgs.parse(args);
        const matchId = resolveMatchId(parsed.matchId, ctx);
        if (!matchId) {
          return { tool: toolName, source: 'krikbuzz-postgres', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const limit = parsed.limit ?? 12;
        const balls = await prisma.ball.findMany({
          where: { matchId },
          include: { aiCommentary: true },
          orderBy: { seq: 'desc' },
          take: limit,
        });
        envelope = {
          tool: toolName,
          source: 'krikbuzz-postgres',
          dataTimestamp: now,
          coverageNote: balls.length === 0 ? 'No ball-by-ball commentary stored for this match yet.' : undefined,
          data: balls.reverse().map((b) => ({
            seq: b.seq,
            over: `${b.overNumber - 1}.${b.ballInOver}`,
            innings: b.inningsNumber,
            batter: b.batterName,
            bowler: b.bowlerName,
            runs: b.totalRuns,
            extraType: b.extraType,
            isWicket: b.isWicket,
            scoreAfter: `${b.scoreAfter}/${b.wicketsAfter}`,
            commentary: b.aiCommentary?.status === 'generated' ? b.aiCommentary.text : b.shortCommentary,
            commentarySource: b.aiCommentary?.status ?? 'engine',
          })),
        };
        break;
      }

      default:
        return {
          tool: toolName,
          source: 'krikbuzz-tools',
          dataTimestamp: now,
          data: null,
          error: `Unsupported read-only tool: ${toolName}`,
        };
    }

    await cacheSet(cacheKey, envelope, 20);
    return envelope;
  } catch (err) {
    return {
      tool: toolName,
      source: 'krikbuzz-tools',
      dataTimestamp: now,
      data: null,
      error: err instanceof Error ? err.message : 'Tool execution failed',
    };
  }
}
