import { and, asc, desc, eq, gt, gte, inArray, lte, or, sql } from 'drizzle-orm';
import type { Env } from '../types/env.js';
import { createDb } from '../db/index.js';
import { aiCommentaries, balls, innings, matches, series } from '../db/schema.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import { HttpError } from '../utils/http.js';
import {
  ballChipLabel,
  calculateRequiredRunRate,
  computeInningsScorecard,
  formatOvers,
  type BallRecord,
  type ExtraType,
} from './cricketEngine.js';
import { utcDateRangeForLocalDate, type NormalizedMatchStatus } from './matchStatus.js';

export function resolveSourceType(m: { isDemo: boolean; providerName?: string | null }): 'CRICKETDATA' | 'ADMIN_MANAGED' | 'SIMULATED_DEMO' {
  if (m.isDemo || m.providerName === 'demo-simulator') return 'SIMULATED_DEMO';
  if (m.providerName === 'cricketdata' || m.providerName === 'cricapi') return 'CRICKETDATA';
  return 'ADMIN_MANAGED';
}

export interface ActiveMatchState {
  striker: string;
  nonStriker: string;
  nextBatterIndex: number;
  bowler: string;
  bowlerIndex: number;
}

export interface MatchListFilters {
  status?: NormalizedMatchStatus;
  category?: string;
  seriesId?: string;
  team?: string;
  q?: string;
  date?: string;
  tzOffsetMinutes?: number;
  includeDemo?: boolean;
  page?: number;
  limit?: number;
}

export interface GroundedMatchFacts {
  matchId: string;
  title: string;
  isDemo: boolean;
  status: string;
  format: string;
  oversLimit: number;
  venue: string;
  toss: string;
  currentInnings: number;
  targetRuns: number | null;
  resultText: string | null;
  totalDeliveriesStored: number;
  activeState?: {
    striker: string | null;
    nonStriker: string | null;
    bowler: string | null;
  } | null;
  recentOvers?: Array<{
    inningsNumber: number;
    overNumber: number;
    runs: number;
    wickets: number;
    legalBalls: number;
    completed: boolean;
    ballChips: string[];
  }>;
  innings: Array<{
    inningsNumber: number;
    battingTeam: string;
    bowlingTeam: string;
    score: string;
    overs: string;
    runRate: number;
    extras: number;
    topScorer: { name: string; runs: number; balls: number } | null;
    bestBowler: { name: string; wickets: number; runs: number; overs: string } | null;
    batting: Array<{ name: string; runs: number; balls: number; fours: number; sixes: number; strikeRate: number; isOut: boolean; dismissal: string }>;
    bowling: Array<{ name: string; overs: string; runs: number; wickets: number; economy: number }>;
    fallOfWickets: Array<{ wicketNumber: number; score: number; overs: string; batter: string; dismissal: string }>;
  }>;
  latestBall: {
    seq: number;
    over: string;
    batter: string;
    bowler: string;
    runs: number;
    extraType: string;
    isWicket: boolean;
    commentary: string;
  } | null;
}

export function serializeBallRow(ball: {
  id: string;
  matchId: string;
  inningsNumber: number;
  seq: number;
  overNumber: number;
  ballInOver: number;
  isLegal: boolean;
  batterName: string;
  nonStrikerName: string;
  bowlerName: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: string;
  totalRuns: number;
  isBoundary: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  shortCommentary: string;
  createdAt: string;
  aiCommentary?: { text: string; status: string; provider: string; error: string | null } | null;
}) {
  return {
    id: ball.id,
    matchId: ball.matchId,
    inningsNumber: ball.inningsNumber,
    seq: ball.seq,
    overNumber: ball.overNumber,
    ballInOver: ball.ballInOver,
    overLabel: `${ball.overNumber - 1}.${ball.ballInOver}`,
    oversAfter: formatOvers(ball.legalBallsAfter),
    isLegal: ball.isLegal,
    batterName: ball.batterName,
    nonStrikerName: ball.nonStrikerName,
    bowlerName: ball.bowlerName,
    runsOffBat: ball.runsOffBat,
    extraRuns: ball.extraRuns,
    extraType: ball.extraType as ExtraType,
    totalRuns: ball.totalRuns,
    isBoundary: ball.isBoundary,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    dismissedBatter: ball.dismissedBatter,
    scoreAfter: ball.scoreAfter,
    wicketsAfter: ball.wicketsAfter,
    legalBallsAfter: ball.legalBallsAfter,
    chipLabel: ballChipLabel({
      runsOffBat: ball.runsOffBat,
      extraRuns: ball.extraRuns,
      extraType: ball.extraType as ExtraType,
      isWicket: ball.isWicket,
      totalRuns: ball.totalRuns,
    }),
    shortCommentary: ball.shortCommentary,
    aiCommentary: ball.aiCommentary
      ? {
          text: ball.aiCommentary.text,
          status: ball.aiCommentary.status,
          provider: ball.aiCommentary.provider,
          error: ball.aiCommentary.error,
        }
      : null,
    createdAt: ball.createdAt,
  };
}

function parseMeta(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function sortRank(status: string): number {
  if (status === 'live') return 0;
  if (status === 'upcoming') return 1;
  if (status === 'completed') return 2;
  return 3;
}

function ts(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

function compareMatchesForDiscovery(
  a: { status: string; scheduledAt: string | null; completedAt: string | null; updatedAt: string },
  b: { status: string; scheduledAt: string | null; completedAt: string | null; updatedAt: string }
): number {
  const ra = sortRank(a.status);
  const rb = sortRank(b.status);
  if (ra !== rb) return ra - rb;

  if (a.status === 'live') {
    const uDiff = (ts(b.updatedAt) ?? 0) - (ts(a.updatedAt) ?? 0);
    if (uDiff !== 0) return uDiff;
    return (ts(a.scheduledAt) ?? Number.MAX_SAFE_INTEGER) - (ts(b.scheduledAt) ?? Number.MAX_SAFE_INTEGER);
  }
  if (a.status === 'upcoming') {
    const sA = ts(a.scheduledAt) ?? Number.MAX_SAFE_INTEGER;
    const sB = ts(b.scheduledAt) ?? Number.MAX_SAFE_INTEGER;
    if (sA !== sB) return sA - sB;
    return (ts(b.updatedAt) ?? 0) - (ts(a.updatedAt) ?? 0);
  }
  const tA = ts(a.scheduledAt) ?? ts(a.completedAt) ?? ts(a.updatedAt) ?? 0;
  const tB = ts(b.scheduledAt) ?? ts(b.completedAt) ?? ts(b.updatedAt) ?? 0;
  return tB - tA;
}

export async function listMatches(env: Env, filters: MatchListFilters = {}) {
  const result = await listMatchesPaginated(env, filters);
  return result.matches;
}

export async function listMatchesPaginated(env: Env, filters: MatchListFilters = {}) {
  const cacheKey = `matches:v2:${JSON.stringify(filters)}`;
  const cached = cacheGet<Awaited<ReturnType<typeof queryMatches>>>(cacheKey);
  if (cached) return cached;

  const result = await queryMatches(env, filters);
  cacheSet(cacheKey, result, 3);
  return result;
}

async function queryMatches(env: Env, filters: MatchListFilters) {
  const db = createDb(env.DB);
  const conditions = [];

  if (filters.includeDemo === false) {
    conditions.push(eq(matches.isDemo, false));
  }
  if (filters.status) {
    conditions.push(eq(matches.status, filters.status));
  }
  if (filters.category && filters.category !== 'all') {
    conditions.push(eq(matches.category, filters.category));
  }
  if (filters.seriesId) {
    conditions.push(eq(matches.seriesId, filters.seriesId));
  }
  if (filters.team && filters.team.trim()) {
    const t = filters.team.trim().toLowerCase();
    const pat = `%${t}%`;
    conditions.push(
      or(
        sql`LOWER(${matches.teamAShort}) = ${t}`,
        sql`LOWER(${matches.teamBShort}) = ${t}`,
        sql`LOWER(${matches.teamAName}) LIKE ${pat}`,
        sql`LOWER(${matches.teamBName}) LIKE ${pat}`
      )
    );
  }
  if (filters.q && filters.q.trim()) {
    const pat = `%${filters.q.trim().toLowerCase()}%`;
    conditions.push(
      or(
        sql`LOWER(${matches.title}) LIKE ${pat}`,
        sql`LOWER(${matches.seriesName}) LIKE ${pat}`,
        sql`LOWER(${matches.venue}) LIKE ${pat}`,
        sql`LOWER(${matches.teamAName}) LIKE ${pat}`,
        sql`LOWER(${matches.teamBName}) LIKE ${pat}`,
        sql`LOWER(${matches.teamAShort}) LIKE ${pat}`,
        sql`LOWER(${matches.teamBShort}) LIKE ${pat}`
      )
    );
  }
  if (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
    const range = utcDateRangeForLocalDate(filters.date, filters.tzOffsetMinutes ?? 0);
    if (range) {
      conditions.push(and(gte(matches.scheduledAt, range.gte), lte(matches.scheduledAt, range.lte)));
    }
  }

  const whereExpr = conditions.length > 0 ? and(...conditions) : undefined;
  const limit = Math.min(Math.max(1, filters.limit ?? 100), 200);
  const page = Math.max(1, filters.page ?? 1);

  const countRows = await db
    .select({ cnt: sql<number>`COUNT(*)` })
    .from(matches)
    .where(whereExpr);
  const total = Number(countRows[0]?.cnt ?? 0);

  const allMatching = await db
    .select()
    .from(matches)
    .where(whereExpr)
    .orderBy(
      filters.status === 'completed'
        ? desc(matches.completedAt)
        : filters.status === 'upcoming'
          ? asc(matches.scheduledAt)
          : desc(matches.updatedAt)
    )
    .limit(Math.max(limit * page, 500));

  const sorted = [...allMatching].sort(compareMatchesForDiscovery);
  const startIdx = (page - 1) * limit;
  const pageMatches = sorted.slice(startIdx, startIdx + limit);

  const counts = { live: 0, upcoming: 0, completed: 0, nonLive: 0 };
  for (const m of sorted) {
    if (m.status === 'live') counts.live += 1;
    else if (m.status === 'upcoming') counts.upcoming += 1;
    else if (m.status === 'completed') counts.completed += 1;
    else counts.nonLive += 1;
  }

  // Batch load innings for returned page matches
  const matchIds = pageMatches.map((m) => m.id);
  const inningsByMatch = new Map<string, Array<typeof innings.$inferSelect>>();
  if (matchIds.length > 0) {
    const innRows = await db
      .select()
      .from(innings)
      .where(inArray(innings.matchId, matchIds))
      .orderBy(asc(innings.inningsNumber));
    for (const inn of innRows) {
      const list = inningsByMatch.get(inn.matchId) ?? [];
      list.push(inn);
      inningsByMatch.set(inn.matchId, list);
    }
  }

  return {
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    counts,
    matches: pageMatches.map((m) => {
      const mInnings = inningsByMatch.get(m.id) ?? [];
      const activeInn = mInnings.find((i) => i.inningsNumber === m.currentInnings) ?? mInnings[0];
      const meta = parseMeta(m.metadata) as {
        bbbEnabled?: boolean;
        statusText?: string;
        scoreSummary?: Array<{ inningLabel: string; runs: number; wickets: number; overs: number }>;
      };
      const sourceType = resolveSourceType(m);
      const summaryScore =
        !activeInn && meta.scoreSummary && meta.scoreSummary.length > 0
          ? meta.scoreSummary[meta.scoreSummary.length - 1]
          : null;

      return {
        id: m.id,
        title: m.title,
        seriesId: m.seriesId,
        seriesName: m.seriesName,
        category: m.category,
        matchNumber: m.matchNumber,
        venue: m.venue,
        format: m.format,
        oversLimit: m.oversLimit,
        isDemo: m.isDemo,
        sourceType,
        bbbEnabled: Boolean(meta.bbbEnabled),
        providerAttribution: sourceType === 'CRICKETDATA' ? 'CricketData.org' : null,
        status: m.status,
        statusText: meta.statusText ?? m.resultText ?? null,
        scoreSummary: Array.isArray(meta.scoreSummary) ? meta.scoreSummary : [],
        scheduledAt: m.scheduledAt,
        startedAt: m.startedAt,
        completedAt: m.completedAt,
        teamA: { name: m.teamAName, short: m.teamAShort, flag: m.teamAFlag },
        teamB: { name: m.teamBName, short: m.teamBShort, flag: m.teamBFlag },
        tossWinner: m.tossWinner,
        tossDecision: m.tossDecision,
        resultText: m.resultText,
        currentSeq: m.currentSeq,
        currentInnings: m.currentInnings,
        targetRuns: m.targetRuns,
        cycleCount: m.cycleCount,
        providerName: m.providerName,
        lastSyncedAt: m.lastSyncedAt,
        updatedAt: m.updatedAt,
        inningsSummary: mInnings.map((i) => ({
          inningsNumber: i.inningsNumber,
          battingTeam: i.battingTeam,
          bowlingTeam: i.bowlingTeam,
          totalRuns: i.totalRuns,
          wickets: i.wickets,
          legalBalls: i.legalBalls,
          overs: formatOvers(i.legalBalls),
          extras: i.extras,
          status: i.status,
        })),
        liveScore: activeInn
          ? `${activeInn.battingTeam} ${activeInn.totalRuns}/${activeInn.wickets} (${formatOvers(activeInn.legalBalls)})`
          : summaryScore
            ? `${summaryScore.inningLabel}: ${summaryScore.runs}/${summaryScore.wickets} (${summaryScore.overs})`
            : null,
      };
    }),
  };
}

export async function getMatchDetail(env: Env, matchId: string) {
  const db = createDb(env.DB);
  const matchRows = await db.select().from(matches).where(eq(matches.id, matchId)).limit(1);
  const match = matchRows[0];
  if (!match) throw new HttpError(404, 'Match not found');

  const [mInnings, mSeriesRows, mBalls] = await Promise.all([
    db.select().from(innings).where(eq(innings.matchId, matchId)).orderBy(asc(innings.inningsNumber)),
    match.seriesId
      ? db
          .select({ id: series.id, name: series.name, shortName: series.shortName, category: series.category })
          .from(series)
          .where(eq(series.id, match.seriesId))
          .limit(1)
      : Promise.resolve([]),
    db
      .select({
        ball: balls,
        ai: {
          text: aiCommentaries.text,
          status: aiCommentaries.status,
          provider: aiCommentaries.provider,
          error: aiCommentaries.error,
        },
      })
      .from(balls)
      .leftJoin(aiCommentaries, eq(aiCommentaries.ballId, balls.id))
      .where(eq(balls.matchId, matchId))
      .orderBy(asc(balls.seq)),
  ]);

  const ballRecords: BallRecord[] = mBalls.map((r) => ({
    ...r.ball,
    extraType: r.ball.extraType as ExtraType,
  }));

  const fullMeta = parseMeta(match.metadata) as {
    activeState?: ActiveMatchState;
    bbbEnabled?: boolean;
    statusText?: string;
    scoreSummary?: unknown[];
  };
  const activeState = fullMeta.activeState;

  const scorecards = mInnings.map((inn) =>
    computeInningsScorecard(
      inn.inningsNumber,
      inn.battingTeam,
      inn.bowlingTeam,
      ballRecords,
      inn.inningsNumber === match.currentInnings ? activeState : undefined
    )
  );

  const currentScorecard =
    scorecards.find((s) => s.inningsNumber === match.currentInnings) ?? scorecards[0] ?? null;
  const requiredRunRate =
    match.targetRuns && currentScorecard
      ? calculateRequiredRunRate(
          match.targetRuns,
          currentScorecard.totalRuns,
          currentScorecard.legalBalls,
          match.oversLimit
        )
      : null;

  const currentOverNumber = currentScorecard ? Math.floor(currentScorecard.legalBalls / 6) + 1 : 1;
  const latestBalls = mBalls
    .slice(-40)
    .reverse()
    .map((r) =>
      serializeBallRow({
        ...r.ball,
        aiCommentary: r.ai && r.ai.text !== null ? r.ai : null,
      })
    );
  const latestBall = latestBalls[0] ?? null;
  const sourceType = resolveSourceType(match);

  return {
    id: match.id,
    title: match.title,
    seriesId: match.seriesId,
    seriesName: match.seriesName,
    series: mSeriesRows[0] ?? null,
    category: match.category,
    matchNumber: match.matchNumber,
    venue: match.venue,
    format: match.format,
    oversLimit: match.oversLimit,
    isDemo: match.isDemo,
    sourceType,
    bbbEnabled: Boolean(fullMeta.bbbEnabled),
    providerAttribution: sourceType === 'CRICKETDATA' ? 'CricketData.org' : null,
    statusText: fullMeta.statusText ?? match.resultText ?? null,
    scoreSummary: Array.isArray(fullMeta.scoreSummary) ? fullMeta.scoreSummary : [],
    status: match.status,
    scheduledAt: match.scheduledAt,
    startedAt: match.startedAt,
    completedAt: match.completedAt,
    teamA: { name: match.teamAName, short: match.teamAShort, flag: match.teamAFlag },
    teamB: { name: match.teamBName, short: match.teamBShort, flag: match.teamBFlag },
    tossWinner: match.tossWinner,
    tossDecision: match.tossDecision,
    resultText: match.resultText,
    currentSeq: match.currentSeq,
    currentInnings: match.currentInnings,
    currentOver: currentOverNumber,
    legalBallsInCurrentOver: currentScorecard ? currentScorecard.legalBalls % 6 : 0,
    targetRuns: match.targetRuns,
    requiredRunRate,
    cycleCount: match.cycleCount,
    providerName: match.providerName,
    lastSyncedAt: match.lastSyncedAt,
    activeState: activeState ?? null,
    updatedAt: match.updatedAt,
    scorecards,
    latestBall,
    recentBalls: latestBalls,
    totalBallsStored: mBalls.length,
  };
}

export async function getBallsSince(env: Env, matchId: string, since: number, limit = 200) {
  const db = createDb(env.DB);
  const exists = await db
    .select({ id: matches.id })
    .from(matches)
    .where(eq(matches.id, matchId))
    .limit(1);
  if (exists.length === 0) throw new HttpError(404, 'Match not found');

  const safeLimit = Math.min(Math.max(1, limit), 1000);
  const rows = await db
    .select({
      ball: balls,
      ai: {
        text: aiCommentaries.text,
        status: aiCommentaries.status,
        provider: aiCommentaries.provider,
        error: aiCommentaries.error,
      },
    })
    .from(balls)
    .leftJoin(aiCommentaries, eq(aiCommentaries.ballId, balls.id))
    .where(and(eq(balls.matchId, matchId), gt(balls.seq, since)))
    .orderBy(asc(balls.seq))
    .limit(safeLimit);

  return rows.map((r) =>
    serializeBallRow({
      ...r.ball,
      aiCommentary: r.ai && r.ai.text !== null ? r.ai : null,
    })
  );
}

export async function buildGroundedMatchFacts(env: Env, matchId: string): Promise<GroundedMatchFacts> {
  const detail = await getMatchDetail(env, matchId);
  return {
    matchId: detail.id,
    title: detail.title,
    isDemo: detail.isDemo,
    status: detail.status,
    format: detail.format,
    oversLimit: detail.oversLimit,
    venue: detail.venue,
    toss: `${detail.tossWinner} won the toss and chose to ${detail.tossDecision}`,
    currentInnings: detail.currentInnings,
    targetRuns: detail.targetRuns,
    resultText: detail.resultText,
    totalDeliveriesStored: detail.totalBallsStored,
    activeState: detail.activeState
      ? {
          striker: detail.activeState.striker ?? null,
          nonStriker: detail.activeState.nonStriker ?? null,
          bowler: detail.activeState.bowler ?? null,
        }
      : null,
    recentOvers: detail.scorecards
      .flatMap((sc) =>
        sc.recentOvers.slice(0, 3).map((ov) => ({
          inningsNumber: ov.inningsNumber,
          overNumber: ov.overNumber,
          runs: ov.runs,
          wickets: ov.wickets,
          legalBalls: ov.legalBalls,
          completed: ov.completed,
          ballChips: ov.balls.map((b) => b.label),
        }))
      )
      .slice(0, 6),
    innings: detail.scorecards.map((sc) => {
      const sortedBat = [...sc.batting].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
      const sortedBowl = [...sc.bowling].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
      const top = sortedBat[0] ?? null;
      const best = sortedBowl[0] ?? null;
      return {
        inningsNumber: sc.inningsNumber,
        battingTeam: sc.battingTeam,
        bowlingTeam: sc.bowlingTeam,
        score: `${sc.totalRuns}/${sc.wickets}`,
        overs: sc.overs,
        runRate: sc.runRate,
        extras: sc.extras.total,
        topScorer: top ? { name: top.name, runs: top.runs, balls: top.balls } : null,
        bestBowler: best ? { name: best.name, wickets: best.wickets, runs: best.runs, overs: best.overs } : null,
        batting: sc.batting.map((b) => ({
          name: b.name,
          runs: b.runs,
          balls: b.balls,
          fours: b.fours,
          sixes: b.sixes,
          strikeRate: b.strikeRate,
          isOut: b.isOut,
          dismissal: b.dismissal,
        })),
        bowling: sc.bowling.map((b) => ({
          name: b.name,
          overs: b.overs,
          runs: b.runs,
          wickets: b.wickets,
          economy: b.economy,
        })),
        fallOfWickets: sc.fallOfWickets.map((f) => ({
          wicketNumber: f.wicketNumber,
          score: f.score,
          overs: f.overs,
          batter: f.batter,
          dismissal: f.dismissal,
        })),
      };
    }),
    latestBall: detail.latestBall
      ? {
          seq: detail.latestBall.seq,
          over: detail.latestBall.overLabel,
          batter: detail.latestBall.batterName,
          bowler: detail.latestBall.bowlerName,
          runs: detail.latestBall.totalRuns,
          extraType: detail.latestBall.extraType,
          isWicket: detail.latestBall.isWicket,
          commentary: detail.latestBall.shortCommentary,
        }
      : null,
  };
}
