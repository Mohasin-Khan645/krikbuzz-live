import { and, asc, desc, eq, gte, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Env } from '../types/env.js';
import { createDb } from '../db/index.js';
import { aiCommentaries, balls, matches, players, series, standings, teams } from '../db/schema.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import { formatOvers } from './cricketEngine.js';
import { getMatchDetail, listMatches } from './matchService.js';
import {
  compareHistoricalPlayers as repoCompareHistoricalPlayers,
  getCompetitionRecords as repoGetCompetitionRecords,
  getHistoryStatus as repoGetHistoryStatus,
  getPlayerCareerStats as repoGetPlayerCareerStats,
  getPlayerSeasonStats as repoGetPlayerSeasonStats,
  histFormatSchema,
  histGenderSchema,
  histMetricSchema,
  histScopeSchema,
  resolveHistoricalPlayer,
} from '../repositories/historyRepository.js';

export interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: {
    type: 'OBJECT';
    properties: Record<string, { type: 'STRING' | 'INTEGER' | 'BOOLEAN'; description: string }>;
    required?: string[];
  };
}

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

export const CRICKET_TOOL_DECLARATIONS: GeminiFunctionDeclaration[] = [
  {
    name: 'searchMatches',
    description:
      'Search Krikbuzz stored matches by status (live, upcoming, completed), category, team name/code, series, date (YYYY-MM-DD), or keyword. Excludes simulated demo matches unless includeDemo=true.',
    parameters: {
      type: 'OBJECT',
      properties: {
        status: { type: 'STRING', description: 'live | upcoming | completed' },
        category: { type: 'STRING', description: 'international | league | domestic' },
        team: { type: 'STRING', description: 'Team name or short code, e.g. IND or India' },
        q: { type: 'STRING', description: 'Keyword search across title, venue, teams, series' },
        date: { type: 'STRING', description: 'Optional UTC date filter YYYY-MM-DD' },
        includeDemo: { type: 'BOOLEAN', description: 'Include simulated demo matches (default false)' },
        limit: { type: 'INTEGER', description: 'Max matches to return (1-20)' },
      },
    },
  },
  {
    name: 'getMatchDetails',
    description:
      'Get metadata, venue, toss, format, status, teams, result, and source attribution for a specific Krikbuzz match ID.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
      },
    },
  },
  {
    name: 'getLiveScore',
    description:
      'Get the current score, wickets, overs, run rate, required run rate, target, current batters/bowler, and latest delivery for a Krikbuzz match.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
      },
    },
  },
  {
    name: 'getMatchScorecard',
    description:
      'Get the full innings batting scorecard, bowling figures, extras, partnerships, and fall of wickets for a Krikbuzz match.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
        inningsNumber: { type: 'INTEGER', description: 'Optional specific innings number (1 or 2)' },
      },
    },
  },
  {
    name: 'getPlayerProfile',
    description: 'Look up a player profile in the Krikbuzz database and appearances in stored match deliveries.',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerName: { type: 'STRING', description: 'Full or partial player name' },
      },
      required: ['playerName'],
    },
  },
  {
    name: 'getPlayerCareerStats',
    description:
      'Aggregate batting and bowling stats for a player from Krikbuzz stored match deliveries (note: only reflects Krikbuzz local database, NOT complete international career history).',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerName: { type: 'STRING', description: 'Full or partial player name' },
        format: { type: 'STRING', description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['playerName'],
    },
  },
  {
    name: 'comparePlayers',
    description: 'Compare two players side-by-side using Krikbuzz stored match deliveries for the same format/scope.',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerA: { type: 'STRING', description: 'First player name' },
        playerB: { type: 'STRING', description: 'Second player name' },
        format: { type: 'STRING', description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['playerA', 'playerB'],
    },
  },
  {
    name: 'getSeriesDetails',
    description: 'Get series/tournament details, fixtures, and results stored in Krikbuzz.',
    parameters: {
      type: 'OBJECT',
      properties: {
        seriesId: { type: 'STRING', description: 'Optional exact series ID' },
        q: { type: 'STRING', description: 'Optional series name search keyword' },
      },
    },
  },
  {
    name: 'getTournamentStandings',
    description: 'Get the stored points table / team standings for a Krikbuzz series.',
    parameters: {
      type: 'OBJECT',
      properties: {
        seriesId: { type: 'STRING', description: 'Series ID' },
      },
      required: ['seriesId'],
    },
  },
  {
    name: 'getTopRunScorers',
    description:
      'Aggregate top run scorers from Krikbuzz stored deliveries, optionally filtered by matchId, seriesId, format, or year.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Optional match ID filter' },
        seriesId: { type: 'STRING', description: 'Optional series ID filter' },
        format: { type: 'STRING', description: 'Optional format filter: T20, ODI, Test' },
        year: { type: 'INTEGER', description: 'Optional year filter (e.g. 2026)' },
        limit: { type: 'INTEGER', description: 'Number of players to return (1-20)' },
      },
    },
  },
  {
    name: 'getTopWicketTakers',
    description:
      'Aggregate top wicket takers from Krikbuzz stored deliveries, optionally filtered by matchId, seriesId, format, or year.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Optional match ID filter' },
        seriesId: { type: 'STRING', description: 'Optional series ID filter' },
        format: { type: 'STRING', description: 'Optional format filter: T20, ODI, Test' },
        year: { type: 'INTEGER', description: 'Optional year filter (e.g. 2026)' },
        limit: { type: 'INTEGER', description: 'Number of players to return (1-20)' },
      },
    },
  },
  {
    name: 'getTeamStatistics',
    description: 'Summarize stored match counts, wins/losses, and recent results for a team in Krikbuzz.',
    parameters: {
      type: 'OBJECT',
      properties: {
        team: { type: 'STRING', description: 'Team name or short code' },
        format: { type: 'STRING', description: 'Optional format filter: T20, ODI, Test' },
      },
      required: ['team'],
    },
  },
  {
    name: 'getRecentCommentary',
    description: 'Get recent ball-by-ball deliveries and commentary for a Krikbuzz match.',
    parameters: {
      type: 'OBJECT',
      properties: {
        matchId: { type: 'STRING', description: 'Krikbuzz match ID (defaults to active match context if omitted)' },
        limit: { type: 'INTEGER', description: 'Number of recent deliveries (1-30)' },
      },
    },
  },
];

// Separate read-only historical tools backed by `env.HISTORY_DB` (Cricsheet 2001-2026).
// Kept distinct from `CRICKET_TOOL_DECLARATIONS` so live/legacy routing stays unaffected when HISTORY_DB is absent.
export const HISTORICAL_TOOL_DECLARATIONS: GeminiFunctionDeclaration[] = [
  {
    name: 'getHistoricalPlayerStats',
    description:
      'Retrieve historical career batting and bowling stats from Cricsheet (2001-2026) for a player by name or ID, filtered by format/scope/gender.',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerQuery: { type: 'STRING', description: 'Player name or Cricsheet ID (e.g. Virat Kohli, ba607b88)' },
        format: { type: 'STRING', description: 'Optional: Test | ODI | T20I | T20 | ODM | MDM' },
        scope: { type: 'STRING', description: 'Optional: INTL | IPL | DOMESTIC_T20 | OTHER' },
        gender: { type: 'STRING', description: 'Optional: male | female' },
      },
      required: ['playerQuery'],
    },
  },
  {
    name: 'getHistoricalSeasonStats',
    description:
      'Retrieve season-by-season historical stats from Cricsheet for a player, optionally filtered by competition, format, seasonYear, or gender.',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerQuery: { type: 'STRING', description: 'Player name or Cricsheet ID' },
        format: { type: 'STRING', description: 'Optional: Test | ODI | T20I | T20' },
        competition: { type: 'STRING', description: 'Optional: IPL | INTL_ODI | INTL_T20I | INTL_Test' },
        seasonYear: { type: 'INTEGER', description: 'Optional year (e.g. 2024)' },
        gender: { type: 'STRING', description: 'Optional: male | female' },
        limit: { type: 'INTEGER', description: 'Max season rows (1-20)' },
      },
      required: ['playerQuery'],
    },
  },
  {
    name: 'getHistoricalRecords',
    description:
      'Retrieve precomputed competition leaderboards/records from Cricsheet (e.g. IPL, INTL_ODI, INTL_T20I, INTL_Test).',
    parameters: {
      type: 'OBJECT',
      properties: {
        competition: { type: 'STRING', description: 'Competition key: IPL | INTL_ODI | INTL_T20I | INTL_Test' },
        gender: { type: 'STRING', description: 'male | female (default male)' },
        metric: { type: 'STRING', description: 'runs | wickets | hundreds | fifties | sixes | fours | high_score | five_fers' },
        limit: { type: 'INTEGER', description: 'Max entries (1-25)' },
      },
      required: ['competition'],
    },
  },
  {
    name: 'compareHistoricalPlayers',
    description:
      'Compare two players side-by-side using Cricsheet historical career stats across matching format, scope, and gender.',
    parameters: {
      type: 'OBJECT',
      properties: {
        playerA: { type: 'STRING', description: 'First player name or ID' },
        playerB: { type: 'STRING', description: 'Second player name or ID' },
        format: { type: 'STRING', description: 'Optional: Test | ODI | T20I | T20' },
        scope: { type: 'STRING', description: 'Optional: INTL | IPL | DOMESTIC_T20 | OTHER' },
        gender: { type: 'STRING', description: 'Optional: male | female' },
      },
      required: ['playerA', 'playerB'],
    },
  },
];

const histPlayerStatsToolArgs = z.object({
  playerQuery: z.string().trim().min(2).max(80),
  format: histFormatSchema.optional(),
  scope: histScopeSchema.optional(),
  gender: histGenderSchema.optional(),
});

const histSeasonStatsToolArgs = z.object({
  playerQuery: z.string().trim().min(2).max(80),
  format: histFormatSchema.optional(),
  competition: z.string().trim().min(1).max(80).optional(),
  seasonYear: z.number().int().min(1877).max(2100).optional(),
  gender: histGenderSchema.optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const histRecordsToolArgs = z.object({
  competition: z.string().trim().min(1).max(80),
  gender: histGenderSchema.default('male'),
  metric: histMetricSchema.default('runs'),
  limit: z.number().int().min(1).max(25).optional(),
});

const histCompareToolArgs = z.object({
  playerA: z.string().trim().min(2).max(80),
  playerB: z.string().trim().min(2).max(80),
  format: histFormatSchema.optional(),
  scope: histScopeSchema.optional(),
  gender: histGenderSchema.optional(),
});

const searchMatchesArgs = z.object({
  status: z.enum(['live', 'upcoming', 'completed']).optional(),
  category: z.string().max(40).optional(),
  team: z.string().max(80).optional(),
  q: z.string().max(120).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  includeDemo: z.boolean().optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const matchIdArgs = z.object({ matchId: z.string().min(1).max(120).optional() });
const scorecardArgs = z.object({
  matchId: z.string().min(1).max(120).optional(),
  inningsNumber: z.number().int().min(1).max(4).optional(),
});
const playerNameArgs = z.object({ playerName: z.string().trim().min(2).max(100) });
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
const standingsArgs = z.object({ seriesId: z.string().trim().min(1).max(120) });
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

const NON_BOWLER_WICKETS = new Set([
  'run out',
  'runout',
  'retired hurt',
  'obstructing the field',
  'timed out',
]);

async function aggregateStoredPlayerStats(env: Env, playerName: string, format?: string) {
  const db = createDb(env.DB);
  const pat = `%${playerName.toLowerCase()}%`;
  const conds = [
    or(
      sql`LOWER(${balls.batterName}) LIKE ${pat}`,
      sql`LOWER(${balls.bowlerName}) LIKE ${pat}`
    ),
  ];
  if (format) {
    conds.push(sql`LOWER(${matches.format}) = ${format.toLowerCase()}`);
  }

  const rows = await db
    .select({
      ball: balls,
      isDemo: matches.isDemo,
    })
    .from(balls)
    .innerJoin(matches, eq(matches.id, balls.matchId))
    .where(and(...conds))
    .orderBy(asc(balls.createdAt))
    .limit(5000);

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

  for (const { ball: b } of rows) {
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
      if (
        b.isWicket &&
        b.extraType !== 'noball' &&
        !NON_BOWLER_WICKETS.has((b.wicketType ?? '').toLowerCase())
      ) {
        wickets += 1;
      }
    }
  }

  return {
    query: playerName,
    formatFilter: format ?? 'ALL',
    matchesFoundInLocalDb: matchesSeen.size,
    deliveriesAnalyzed: rows.length,
    includesSimulatedDemo: rows.some((r) => r.isDemo),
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
  env: Env,
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: ToolExecutionContext = {}
): Promise<ToolResultEnvelope> {
  const now = new Date().toISOString();
  const args = rawArgs ?? {};
  const cacheKey = `aitool:${toolName}:${JSON.stringify({ args, matchId: ctx.activeMatchId ?? null })}`;
  const cached = cacheGet<ToolResultEnvelope>(cacheKey);
  if (cached) return cached;

  const db = createDb(env.DB);

  try {
    let envelope: ToolResultEnvelope;

    switch (toolName) {
      case 'searchMatches': {
        const parsed = searchMatchesArgs.parse(args);
        const rows = await listMatches(env, {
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
          source: 'krikbuzz-d1',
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
          return { tool: toolName, source: 'krikbuzz-d1', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(env, matchId);
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-d1' : 'krikbuzz-d1',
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
          return { tool: toolName, source: 'krikbuzz-d1', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(env, matchId);
        const current = detail.scorecards.find((s) => s.inningsNumber === detail.currentInnings) ?? detail.scorecards[0] ?? null;
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-d1' : 'krikbuzz-d1',
          dataTimestamp: detail.updatedAt,
          coverageNote: detail.isDemo
            ? 'Simulated demo match.'
            : detail.totalBallsStored === 0
              ? 'Ball-by-ball deliveries not stored; showing summary score if available.'
              : undefined,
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
          return { tool: toolName, source: 'krikbuzz-d1', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const detail = await getMatchDetail(env, matchId);
        const scorecards = parsed.inningsNumber
          ? detail.scorecards.filter((s) => s.inningsNumber === parsed.inningsNumber)
          : detail.scorecards;
        envelope = {
          tool: toolName,
          source: detail.sourceType === 'CRICKETDATA' ? 'cricketdata-synced-d1' : 'krikbuzz-d1',
          dataTimestamp: detail.updatedAt,
          coverageNote: detail.isDemo
            ? 'Simulated demo match.'
            : detail.totalBallsStored === 0
              ? 'Detailed ball-by-ball scorecard is not stored locally for this match.'
              : undefined,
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
        const pat = `%${parsed.playerName.toLowerCase()}%`;
        const playerRows = await db
          .select({
            id: players.id,
            name: players.name,
            role: players.role,
            battingStyle: players.battingStyle,
            bowlingStyle: players.bowlingStyle,
            teamName: teams.name,
          })
          .from(players)
          .leftJoin(teams, eq(teams.id, players.teamId))
          .where(sql`LOWER(${players.name}) LIKE ${pat}`)
          .limit(5);

        const appearances = await db
          .select({ matchId: balls.matchId })
          .from(balls)
          .where(
            or(
              sql`LOWER(${balls.batterName}) LIKE ${pat}`,
              sql`LOWER(${balls.bowlerName}) LIKE ${pat}`
            )
          )
          .limit(100);

        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1',
          dataTimestamp: now,
          coverageNote:
            playerRows.length === 0 && appearances.length === 0
              ? 'Player not found in Krikbuzz local database; external career profile data requires Search grounding.'
              : 'Profile derived from Krikbuzz stored player directory and local match appearances only.',
          data: {
            directoryMatches: playerRows.map((p) => ({
              id: p.id,
              name: p.name,
              role: p.role,
              battingStyle: p.battingStyle,
              bowlingStyle: p.bowlingStyle,
              team: p.teamName ?? null,
            })),
            localAppearanceMatches: [...new Set(appearances.map((a) => a.matchId))],
          },
        };
        break;
      }

      case 'getPlayerCareerStats': {
        const parsed = playerStatsArgs.parse(args);
        const stats = await aggregateStoredPlayerStats(env, parsed.playerName, parsed.format);
        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1-balls',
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
          aggregateStoredPlayerStats(env, parsed.playerA, parsed.format),
          aggregateStoredPlayerStats(env, parsed.playerB, parsed.format),
        ]);
        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1-balls',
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
          const s = (await db.select().from(series).where(eq(series.id, parsed.seriesId)).limit(1))[0];
          const sMatches = s
            ? await db
                .select({
                  id: matches.id,
                  title: matches.title,
                  status: matches.status,
                  format: matches.format,
                  resultText: matches.resultText,
                  scheduledAt: matches.scheduledAt,
                  isDemo: matches.isDemo,
                })
                .from(matches)
                .where(eq(matches.seriesId, s.id))
                .orderBy(asc(matches.scheduledAt))
                .limit(25)
            : [];
          envelope = {
            tool: toolName,
            source: 'krikbuzz-d1',
            dataTimestamp: now,
            data: s ? { ...s, matches: sMatches } : null,
            error: s ? undefined : 'Series not found',
          };
        } else {
          const conds = [eq(series.isDemo, false)];
          if (parsed.q) {
            const pat = `%${parsed.q.toLowerCase()}%`;
            conds.push(
              or(sql`LOWER(${series.name}) LIKE ${pat}`, sql`LOWER(${series.shortName}) LIKE ${pat}`)!
            );
          }
          const rows = await db
            .select()
            .from(series)
            .where(and(...conds))
            .orderBy(desc(series.updatedAt))
            .limit(15);
          const data = await Promise.all(
            rows.map(async (r) => {
              const [mc, sc] = await Promise.all([
                db.select({ cnt: sql<number>`COUNT(*)` }).from(matches).where(eq(matches.seriesId, r.id)),
                db.select({ cnt: sql<number>`COUNT(*)` }).from(standings).where(eq(standings.seriesId, r.id)),
              ]);
              return {
                id: r.id,
                name: r.name,
                shortName: r.shortName,
                category: r.category,
                format: r.format,
                status: r.status,
                matchCount: Number(mc[0]?.cnt ?? 0),
                hasStandings: Number(sc[0]?.cnt ?? 0) > 0,
              };
            })
          );
          envelope = {
            tool: toolName,
            source: 'krikbuzz-d1',
            dataTimestamp: now,
            data,
          };
        }
        break;
      }

      case 'getTournamentStandings': {
        const parsed = standingsArgs.parse(args);
        const rows = await db
          .select({
            groupName: standings.groupName,
            position: standings.position,
            played: standings.played,
            won: standings.won,
            lost: standings.lost,
            tied: standings.tied,
            noResult: standings.noResult,
            points: standings.points,
            netRunRate: standings.netRunRate,
            teamName: teams.name,
          })
          .from(standings)
          .innerJoin(teams, eq(teams.id, standings.teamId))
          .where(eq(standings.seriesId, parsed.seriesId))
          .orderBy(asc(standings.groupName), asc(standings.position));
        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1',
          dataTimestamp: now,
          coverageNote: rows.length === 0 ? 'No standings stored for this series.' : undefined,
          data: rows.map((s) => ({
            group: s.groupName,
            position: s.position,
            team: s.teamName,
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
        const conds = [];
        if (parsed.matchId) conds.push(eq(matches.id, parsed.matchId));
        else conds.push(eq(matches.isDemo, false));
        if (parsed.seriesId) conds.push(eq(matches.seriesId, parsed.seriesId));
        if (parsed.format) conds.push(sql`LOWER(${matches.format}) = ${parsed.format.toLowerCase()}`);
        if (parsed.year) {
          conds.push(gte(balls.createdAt, `${parsed.year}-01-01T00:00:00.000Z`));
          conds.push(lte(balls.createdAt, `${parsed.year}-12-31T23:59:59.999Z`));
        }

        const rows = await db
          .select({
            batterName: balls.batterName,
            runsOffBat: balls.runsOffBat,
            extraType: balls.extraType,
            isBoundary: balls.isBoundary,
            matchId: balls.matchId,
          })
          .from(balls)
          .innerJoin(matches, eq(matches.id, balls.matchId))
          .where(and(...conds))
          .limit(10000);

        const stats = new Map<string, { name: string; runs: number; balls: number; fours: number; sixes: number; matches: Set<string> }>();
        for (const b of rows) {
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
          source: 'krikbuzz-d1-balls',
          dataTimestamp: now,
          coverageNote:
            leaders.length === 0
              ? 'No matching ball-by-ball records stored in Krikbuzz for this filter. International/historical leaderboards are NOT stored locally.'
              : 'Aggregated strictly from stored Krikbuzz ball-by-ball records; does NOT represent complete global international cricket totals.',
          data: { filter: parsed, deliveriesAnalyzed: rows.length, leaders },
        };
        break;
      }

      case 'getTopWicketTakers': {
        const parsed = leaderboardArgs.parse(args);
        const conds = [];
        if (parsed.matchId) conds.push(eq(matches.id, parsed.matchId));
        else conds.push(eq(matches.isDemo, false));
        if (parsed.seriesId) conds.push(eq(matches.seriesId, parsed.seriesId));
        if (parsed.format) conds.push(sql`LOWER(${matches.format}) = ${parsed.format.toLowerCase()}`);
        if (parsed.year) {
          conds.push(gte(balls.createdAt, `${parsed.year}-01-01T00:00:00.000Z`));
          conds.push(lte(balls.createdAt, `${parsed.year}-12-31T23:59:59.999Z`));
        }

        const rows = await db
          .select({
            bowlerName: balls.bowlerName,
            isWicket: balls.isWicket,
            wicketType: balls.wicketType,
            extraType: balls.extraType,
            isLegal: balls.isLegal,
            runsOffBat: balls.runsOffBat,
            extraRuns: balls.extraRuns,
            matchId: balls.matchId,
          })
          .from(balls)
          .innerJoin(matches, eq(matches.id, balls.matchId))
          .where(and(...conds))
          .limit(10000);

        const stats = new Map<string, { name: string; wickets: number; legalBalls: number; runs: number; matches: Set<string> }>();
        for (const b of rows) {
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
          source: 'krikbuzz-d1-balls',
          dataTimestamp: now,
          coverageNote:
            leaders.length === 0
              ? 'No matching ball-by-ball records stored in Krikbuzz for this filter. International/historical leaderboards are NOT stored locally.'
              : 'Aggregated strictly from stored Krikbuzz ball-by-ball records; does NOT represent complete global international cricket totals.',
          data: { filter: parsed, deliveriesAnalyzed: rows.length, leaders },
        };
        break;
      }

      case 'getTeamStatistics': {
        const parsed = teamStatsArgs.parse(args);
        const t = parsed.team.toLowerCase();
        const pat = `%${t}%`;
        const conds = [
          eq(matches.isDemo, false),
          or(
            sql`LOWER(${matches.teamAShort}) = ${t}`,
            sql`LOWER(${matches.teamBShort}) = ${t}`,
            sql`LOWER(${matches.teamAName}) LIKE ${pat}`,
            sql`LOWER(${matches.teamBName}) LIKE ${pat}`
          ),
        ];
        if (parsed.format) {
          conds.push(sql`LOWER(${matches.format}) = ${parsed.format.toLowerCase()}`);
        }

        const rows = await db
          .select({
            id: matches.id,
            title: matches.title,
            status: matches.status,
            format: matches.format,
            resultText: matches.resultText,
            scheduledAt: matches.scheduledAt,
            teamAName: matches.teamAName,
            teamBName: matches.teamBName,
          })
          .from(matches)
          .where(and(...conds))
          .orderBy(desc(matches.scheduledAt))
          .limit(50);

        const completed = rows.filter((m) => m.status === 'completed');
        const wins = completed.filter((m) => (m.resultText ?? '').toLowerCase().includes(`${t} won`)).length;

        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1',
          dataTimestamp: now,
          coverageNote: 'Reflects matches stored/synced in Krikbuzz only; does not represent all-time international records.',
          data: {
            teamQuery: parsed.team,
            format: parsed.format ?? 'ALL',
            matchesStored: rows.length,
            completed: completed.length,
            live: rows.filter((m) => m.status === 'live').length,
            upcoming: rows.filter((m) => m.status === 'upcoming').length,
            winsMatchedInResultText: wins,
            recentMatches: rows.slice(0, 8),
          },
        };
        break;
      }

      case 'getRecentCommentary': {
        const parsed = commentaryArgs.parse(args);
        const matchId = resolveMatchId(parsed.matchId, ctx);
        if (!matchId) {
          return { tool: toolName, source: 'krikbuzz-d1', dataTimestamp: now, data: null, error: 'No matchId provided or active.' };
        }
        const limit = parsed.limit ?? 12;
        const rows = await db
          .select({
            seq: balls.seq,
            overNumber: balls.overNumber,
            ballInOver: balls.ballInOver,
            inningsNumber: balls.inningsNumber,
            batterName: balls.batterName,
            bowlerName: balls.bowlerName,
            totalRuns: balls.totalRuns,
            extraType: balls.extraType,
            isWicket: balls.isWicket,
            scoreAfter: balls.scoreAfter,
            wicketsAfter: balls.wicketsAfter,
            shortCommentary: balls.shortCommentary,
            aiText: aiCommentaries.text,
            aiStatus: aiCommentaries.status,
          })
          .from(balls)
          .leftJoin(aiCommentaries, eq(aiCommentaries.ballId, balls.id))
          .where(eq(balls.matchId, matchId))
          .orderBy(desc(balls.seq))
          .limit(limit);

        envelope = {
          tool: toolName,
          source: 'krikbuzz-d1',
          dataTimestamp: now,
          coverageNote: rows.length === 0 ? 'No ball-by-ball commentary stored for this match yet.' : undefined,
          data: rows.reverse().map((b) => ({
            seq: b.seq,
            over: `${b.overNumber - 1}.${b.ballInOver}`,
            innings: b.inningsNumber,
            batter: b.batterName,
            bowler: b.bowlerName,
            runs: b.totalRuns,
            extraType: b.extraType,
            isWicket: b.isWicket,
            scoreAfter: `${b.scoreAfter}/${b.wicketsAfter}`,
            commentary: b.aiStatus === 'generated' && b.aiText ? b.aiText : b.shortCommentary,
            commentarySource: b.aiStatus ?? 'engine',
          })),
        };
        break;
      }

      case 'getHistoricalPlayerStats': {
        if (!env.HISTORY_DB) {
          return {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: 'Historical database (HISTORY_DB) is not configured in this environment.',
            data: null,
          };
        }
        const parsed = histPlayerStatsToolArgs.parse(args);
        const [status, resolved] = await Promise.all([
          repoGetHistoryStatus(env.HISTORY_DB),
          resolveHistoricalPlayer(env.HISTORY_DB, parsed.playerQuery),
        ]);
        if (!resolved.player) {
          envelope = {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: status.coverageNote,
            data: { query: parsed.playerQuery, player: null, career: [], status },
          };
          break;
        }
        const career = await repoGetPlayerCareerStats(env.HISTORY_DB, resolved.player.id, {
          format: parsed.format,
          scope: parsed.scope,
          gender: parsed.gender,
        });
        envelope = {
          tool: toolName,
          source: 'cricsheet-history-d1',
          dataTimestamp: status.importedAt ?? now,
          coverageNote:
            career.length === 0 && !status.tables.hist_career_stats
              ? 'Historical career table is currently empty; import is incomplete.'
              : status.coverageNote,
          data: {
            player: resolved.player,
            filters: { format: parsed.format ?? 'ALL', scope: parsed.scope ?? 'ALL', gender: parsed.gender ?? 'ALL' },
            career,
            isComplete: status.isComplete,
          },
        };
        break;
      }

      case 'getHistoricalSeasonStats': {
        if (!env.HISTORY_DB) {
          return {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: 'Historical database (HISTORY_DB) is not configured in this environment.',
            data: null,
          };
        }
        const parsed = histSeasonStatsToolArgs.parse(args);
        const [status, resolved] = await Promise.all([
          repoGetHistoryStatus(env.HISTORY_DB),
          resolveHistoricalPlayer(env.HISTORY_DB, parsed.playerQuery),
        ]);
        if (!resolved.player) {
          envelope = {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: status.coverageNote,
            data: { query: parsed.playerQuery, player: null, seasons: [], isComplete: status.isComplete },
          };
          break;
        }
        const result = await repoGetPlayerSeasonStats(env.HISTORY_DB, resolved.player.id, {
          format: parsed.format,
          competition: parsed.competition,
          seasonYear: parsed.seasonYear,
          gender: parsed.gender,
          limit: parsed.limit ?? 10,
          offset: 0,
        });
        envelope = {
          tool: toolName,
          source: 'cricsheet-history-d1',
          dataTimestamp: status.importedAt ?? now,
          coverageNote: !status.tables.hist_season_stats
            ? 'Historical season statistics table is currently EMPTY (import incomplete). Do NOT treat this as zero runs or missing seasons.'
            : status.coverageNote,
          data: {
            player: resolved.player,
            filters: {
              format: parsed.format ?? 'ALL',
              competition: parsed.competition ?? 'ALL',
              seasonYear: parsed.seasonYear ?? 'ALL',
              gender: parsed.gender ?? 'ALL',
            },
            seasons: result.seasons,
            isComplete: status.isComplete,
          },
        };
        break;
      }

      case 'getHistoricalRecords': {
        if (!env.HISTORY_DB) {
          return {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: 'Historical database (HISTORY_DB) is not configured in this environment.',
            data: null,
          };
        }
        const parsed = histRecordsToolArgs.parse(args);
        const [status, result] = await Promise.all([
          repoGetHistoryStatus(env.HISTORY_DB),
          repoGetCompetitionRecords(env.HISTORY_DB, {
            competition: parsed.competition,
            gender: parsed.gender,
            metric: parsed.metric,
            limit: parsed.limit ?? 10,
            offset: 0,
          }),
        ]);
        envelope = {
          tool: toolName,
          source: 'cricsheet-history-d1',
          dataTimestamp: status.importedAt ?? now,
          coverageNote: !status.tables.hist_competition_records
            ? 'Historical competition records table is currently EMPTY (import incomplete). Do NOT report an empty leaderboard as verified records.'
            : status.coverageNote,
          data: { ...result, isComplete: status.isComplete },
        };
        break;
      }

      case 'compareHistoricalPlayers': {
        if (!env.HISTORY_DB) {
          return {
            tool: toolName,
            source: 'cricsheet-history-d1',
            dataTimestamp: now,
            coverageNote: 'Historical database (HISTORY_DB) is not configured in this environment.',
            data: null,
          };
        }
        const parsed = histCompareToolArgs.parse(args);
        const [status, cmp] = await Promise.all([
          repoGetHistoryStatus(env.HISTORY_DB),
          repoCompareHistoricalPlayers(env.HISTORY_DB, parsed),
        ]);
        envelope = {
          tool: toolName,
          source: 'cricsheet-history-d1',
          dataTimestamp: status.importedAt ?? now,
          coverageNote: !status.tables.hist_career_stats
            ? 'Historical career table is currently EMPTY (import incomplete). Cannot compare players until import finishes.'
            : status.coverageNote,
          data: { ...cmp, isComplete: status.isComplete },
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

    cacheSet(cacheKey, envelope, 20);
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
