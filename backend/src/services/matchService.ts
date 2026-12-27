import { MatchStatus, type Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { cacheGet, cacheSet } from '../lib/cache.js';
import { HttpError } from '../middleware/errorHandler.js';
import {
  ballChipLabel,
  calculateRequiredRunRate,
  computeInningsScorecard,
  formatOvers,
  type BallRecord,
} from './cricketEngine.js';
import type { GroundedMatchFacts } from './aiService.js';
import { utcDateRangeForLocalDate, type NormalizedMatchStatus } from './matchStatus.js';

function resolveSourceType(m: { isDemo: boolean; providerName?: string | null }): 'CRICKETDATA' | 'ADMIN_MANAGED' | 'SIMULATED_DEMO' {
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
  date?: string; // YYYY-MM-DD
  tzOffsetMinutes?: number; // East of UTC (e.g. 330 for IST UTC+05:30)
  includeDemo?: boolean;
  page?: number;
  limit?: number;
}

export function serializeBall(ball: {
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
  extraType: BallRecord['extraType'];
  totalRuns: number;
  isBoundary: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  shortCommentary: string;
  createdAt: Date;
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
    extraType: ball.extraType,
    totalRuns: ball.totalRuns,
    isBoundary: ball.isBoundary,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    dismissedBatter: ball.dismissedBatter,
    scoreAfter: ball.scoreAfter,
    wicketsAfter: ball.wicketsAfter,
    legalBallsAfter: ball.legalBallsAfter,
    chipLabel: ballChipLabel(ball),
    shortCommentary: ball.shortCommentary,
    aiCommentary: ball.aiCommentary
      ? {
          text: ball.aiCommentary.text,
          status: ball.aiCommentary.status,
          provider: ball.aiCommentary.provider,
          error: ball.aiCommentary.error,
        }
      : null,
    createdAt: ball.createdAt.toISOString(),
  };
}

export async function listMatches(filters: MatchListFilters = {}) {
  const result = await listMatchesPaginated(filters);
  return result.matches;
}

export async function listMatchesPaginated(filters: MatchListFilters = {}) {
  const cacheKey = `matches:v2:${JSON.stringify(filters)}`;
  const cached = await cacheGet<Awaited<ReturnType<typeof queryMatches>>>(cacheKey);
  if (cached) return cached;

  const result = await queryMatches(filters);
  await cacheSet(cacheKey, result, 3);
  return result;
}

function sortRank(status: string): number {
  if (status === 'live') return 0;
  if (status === 'upcoming') return 1;
  if (status === 'completed') return 2;
  return 3; // abandoned | cancelled | postponed
}

function compareMatchesForDiscovery(
  a: { status: string; scheduledAt: Date | null; completedAt: Date | null; updatedAt: Date },
  b: { status: string; scheduledAt: Date | null; completedAt: Date | null; updatedAt: Date }
): number {
  const ra = sortRank(a.status);
  const rb = sortRank(b.status);
  if (ra !== rb) return ra - rb;

  if (a.status === 'live') {
    const uDiff = b.updatedAt.getTime() - a.updatedAt.getTime();
    if (uDiff !== 0) return uDiff;
    return (a.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER) - (b.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER);
  }
  if (a.status === 'upcoming') {
    // Earliest scheduled start time first
    const sA = a.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const sB = b.scheduledAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    if (sA !== sB) return sA - sB;
    return b.updatedAt.getTime() - a.updatedAt.getTime();
  }
  // Completed / abandoned / cancelled / postponed: newest match date first
  const tA = (a.scheduledAt ?? a.completedAt ?? a.updatedAt).getTime();
  const tB = (b.scheduledAt ?? b.completedAt ?? b.updatedAt).getTime();
  return tB - tA;
}

async function queryMatches(filters: MatchListFilters) {
  const where: Prisma.MatchWhereInput = {};

  if (filters.includeDemo === false) {
    where.isDemo = false;
  }
  if (filters.status) {
    where.status = filters.status as MatchStatus;
  }
  if (filters.category && filters.category !== 'all') {
    where.category = filters.category;
  }
  if (filters.seriesId) {
    where.seriesId = filters.seriesId;
  }
  if (filters.team && filters.team.trim()) {
    const t = filters.team.trim();
    where.OR = [
      { teamAShort: { equals: t, mode: 'insensitive' } },
      { teamBShort: { equals: t, mode: 'insensitive' } },
      { teamAName: { contains: t, mode: 'insensitive' } },
      { teamBName: { contains: t, mode: 'insensitive' } },
    ];
  }
  if (filters.q && filters.q.trim()) {
    const q = filters.q.trim();
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : []),
      {
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { seriesName: { contains: q, mode: 'insensitive' } },
          { venue: { contains: q, mode: 'insensitive' } },
          { teamAName: { contains: q, mode: 'insensitive' } },
          { teamBName: { contains: q, mode: 'insensitive' } },
          { teamAShort: { contains: q, mode: 'insensitive' } },
          { teamBShort: { contains: q, mode: 'insensitive' } },
        ],
      },
    ];
  }
  if (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date)) {
    const range = utcDateRangeForLocalDate(filters.date, filters.tzOffsetMinutes ?? 0);
    if (range) {
      where.scheduledAt = range;
    }
  }

  const limit = Math.min(Math.max(1, filters.limit ?? 100), 200);
  const page = Math.max(1, filters.page ?? 1);
  const total = await prisma.match.count({ where });

  const allMatching = await prisma.match.findMany({
    where,
    include: {
      innings: {
        orderBy: { inningsNumber: 'asc' },
      },
      series: {
        select: { id: true, name: true, shortName: true, category: true },
      },
    },
    orderBy:
      filters.status === 'completed'
        ? [{ completedAt: 'desc' }, { scheduledAt: 'desc' }, { updatedAt: 'desc' }]
        : filters.status === 'upcoming'
          ? [{ scheduledAt: 'asc' }, { updatedAt: 'desc' }]
          : [{ updatedAt: 'desc' }],
    take: Math.max(limit * page, 500),
  });

  const sorted = [...allMatching].sort(compareMatchesForDiscovery);
  const startIdx = (page - 1) * limit;
  const matches = sorted.slice(startIdx, startIdx + limit);

  const counts = {
    live: 0,
    upcoming: 0,
    completed: 0,
    nonLive: 0,
  };
  for (const m of sorted) {
    if (m.status === MatchStatus.live) counts.live += 1;
    else if (m.status === MatchStatus.upcoming) counts.upcoming += 1;
    else if (m.status === MatchStatus.completed) counts.completed += 1;
    else counts.nonLive += 1;
  }

  return {
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    counts,
    matches: matches.map((m) => {
    const activeInn = m.innings.find((i) => i.inningsNumber === m.currentInnings) ?? m.innings[0];
    const meta = (m.metadata as {
      bbbEnabled?: boolean;
      statusText?: string;
      scoreSummary?: Array<{ inningLabel: string; runs: number; wickets: number; overs: number }>;
    } | null) ?? {};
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
      scheduledAt: m.scheduledAt?.toISOString() ?? null,
      startedAt: m.startedAt?.toISOString() ?? null,
      completedAt: m.completedAt?.toISOString() ?? null,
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
      lastSyncedAt: m.lastSyncedAt?.toISOString() ?? null,
      updatedAt: m.updatedAt.toISOString(),
      inningsSummary: m.innings.map((i) => ({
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

export async function getMatchDetail(matchId: string) {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    include: {
      innings: { orderBy: { inningsNumber: 'asc' } },
      series: { select: { id: true, name: true, shortName: true, category: true } },
    },
  });
  if (!match) throw new HttpError(404, 'Match not found');

  const balls = await prisma.ball.findMany({
    where: { matchId },
    include: { aiCommentary: true },
    orderBy: { seq: 'asc' },
  });

  const meta = (match.metadata as { activeState?: ActiveMatchState } | null) ?? {};
  const activeState = meta.activeState;

  const scorecards = match.innings.map((inn) =>
    computeInningsScorecard(
      inn.inningsNumber,
      inn.battingTeam,
      inn.bowlingTeam,
      balls as BallRecord[],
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
  const latestBalls = balls.slice(-40).reverse().map(serializeBall);
  const latestBall = latestBalls[0] ?? null;

  const sourceType = resolveSourceType(match);
  const fullMeta = (match.metadata as { bbbEnabled?: boolean; statusText?: string; scoreSummary?: unknown[] } | null) ?? {};
  return {
    id: match.id,
    title: match.title,
    seriesId: match.seriesId,
    seriesName: match.seriesName,
    series: match.series,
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
    scheduledAt: match.scheduledAt?.toISOString() ?? null,
    startedAt: match.startedAt?.toISOString() ?? null,
    completedAt: match.completedAt?.toISOString() ?? null,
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
    lastSyncedAt: match.lastSyncedAt?.toISOString() ?? null,
    activeState: activeState ?? null,
    updatedAt: match.updatedAt.toISOString(),
    scorecards,
    latestBall,
    recentBalls: latestBalls,
    totalBallsStored: balls.length,
  };
}

export async function getBallsSince(matchId: string, since: number, limit = 200) {
  const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
  if (!match) throw new HttpError(404, 'Match not found');

  const balls = await prisma.ball.findMany({
    where: {
      matchId,
      seq: { gt: since },
    },
    include: { aiCommentary: true },
    orderBy: { seq: 'asc' },
    take: Math.min(Math.max(1, limit), 1000),
  });

  return balls.map(serializeBall);
}

export async function buildGroundedMatchFacts(matchId: string): Promise<GroundedMatchFacts> {
  const detail = await getMatchDetail(matchId);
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
