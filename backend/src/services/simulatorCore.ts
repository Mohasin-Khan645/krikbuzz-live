import { CommentaryStatus, ExtraType, InningsStatus, MatchStatus, Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { eventBus } from '../lib/pubsub.js';
import { logger } from '../lib/logger.js';
import { HttpError } from '../middleware/errorHandler.js';
import { generateBallCommentary } from './aiService.js';
import { getNextDeliverySlot, isLegalDelivery } from './cricketEngine.js';
import { serializeBall, type ActiveMatchState } from './matchService.js';
import { scoreCompletedOver } from './predictionService.js';

interface Roster {
  name: string;
  short: string;
  flag: string;
  batters: string[];
  bowlers: string[];
}

interface MatchMetadata {
  rosters: Record<string, Roster>;
  activeState: ActiveMatchState;
}

const DEFAULT_ROSTERS: Record<string, Roster> = {
  IND: {
    name: 'India XI',
    short: 'IND',
    flag: 'IN',
    batters: ['R. Sharma', 'Y. Jaiswal', 'V. Kohli', 'S. Yadav', 'R. Pant', 'H. Pandya', 'R. Jadeja', 'A. Patel', 'K. Yadav', 'J. Bumrah', 'A. Singh'],
    bowlers: ['J. Bumrah', 'A. Singh', 'H. Pandya', 'A. Patel', 'K. Yadav'],
  },
  AUS: {
    name: 'Australia XI',
    short: 'AUS',
    flag: 'AU',
    batters: ['T. Head', 'M. Marsh', 'S. Smith', 'G. Maxwell', 'J. Inglis', 'M. Stoinis', 'T. David', 'P. Cummins', 'M. Starc', 'A. Zampa', 'J. Hazlewood'],
    bowlers: ['M. Starc', 'J. Hazlewood', 'P. Cummins', 'A. Zampa', 'G. Maxwell'],
  },
};

function weightedOutcome(): {
  runsOffBat: number;
  extraRuns: number;
  extraType: ExtraType;
  isWicket: boolean;
  wicketType: string | null;
  isBoundary: boolean;
} {
  const r = Math.random();
  if (r < 0.27) return { runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.59) return { runsOffBat: 1, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.71) return { runsOffBat: 2, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.73) return { runsOffBat: 3, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.84) return { runsOffBat: 4, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: true };
  if (r < 0.90) return { runsOffBat: 6, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null, isBoundary: true };
  if (r < 0.945) {
    const types = ['caught', 'bowled', 'lbw', 'caught behind', 'run out'];
    const wicketType = types[Math.floor(Math.random() * types.length)];
    return { runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, isWicket: true, wicketType, isBoundary: false };
  }
  if (r < 0.97) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.985) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, isWicket: false, wicketType: null, isBoundary: false };
  if (r < 0.993) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.legbye, isWicket: false, wicketType: null, isBoundary: false };
  return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.bye, isWicket: false, wicketType: null, isBoundary: false };
}

function composeShortCommentary(params: {
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: ExtraType;
  isWicket: boolean;
  wicketType: string | null;
}): string {
  const { batter, bowler, runsOffBat, extraRuns, extraType, isWicket, wicketType } = params;
  if (isWicket) {
    if (wicketType === 'bowled') return `WICKET! ${bowler} crashes through the gate and bowls ${batter}.`;
    if (wicketType === 'lbw') return `WICKET! ${bowler} traps ${batter} right in front — LBW.`;
    if (wicketType === 'run out') return `WICKET! Direct hit! ${batter} is caught short of the crease.`;
    return `WICKET! ${batter} is ${wicketType} off ${bowler}. Big breakthrough!`;
  }
  if (extraType === ExtraType.wide) return `Wide ball from ${bowler}, pushed down leg for ${extraRuns} extra.`;
  if (extraType === ExtraType.noball) return `No-ball! ${bowler} oversteps — free hit coming up.`;
  if (extraType === ExtraType.legbye) return `Deflected off the pads, they sneak ${extraRuns} leg-bye.`;
  if (extraType === ExtraType.bye) return `Beats the bat and keeper, ${extraRuns} bye taken.`;
  if (runsOffBat === 6) return `SIX! ${batter} launches ${bowler} cleanly over the ropes.`;
  if (runsOffBat === 4) return `FOUR! Crisp stroke from ${batter}, races away to the fence.`;
  if (runsOffBat === 0) return `Dot ball. ${bowler} hits a tight length to ${batter}.`;
  if (runsOffBat === 1) return `${batter} works ${bowler} into the gap for a quick single.`;
  if (runsOffBat === 2) return `Good placement by ${batter}, pushed firmly for a couple.`;
  return `${batter} pierces the outfield, they run hard for three.`;
}

/**
 * Generates and persists ONE realistic delivery inside a single DB transaction.
 * Guarantees:
 * - Strictly increasing sequence number per match (unique index + atomic increment).
 * - Never broadcasts before DB commit succeeds.
 * - Legal balls only increment overs.
 * - Asynchronous AI commentary never blocks delivery broadcast.
 */
export async function simulateNextBall(matchId: string, options?: { forceRestartIfCompleted?: boolean }) {
  const result = await prisma.$transaction(async (tx) => {
    // Row-level lock on the match row so concurrent simulate calls never race on seq.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM matches WHERE id = ${matchId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new Error(`Match ${matchId} not found`);
    }

    let match = await tx.match.findUniqueOrThrow({
      where: { id: matchId },
      include: { innings: { orderBy: { inningsNumber: 'asc' } } },
    });

    const meta = (match.metadata as unknown as MatchMetadata | null) ?? {
      rosters: DEFAULT_ROSTERS,
      activeState: {
        striker: DEFAULT_ROSTERS.IND.batters[0],
        nonStriker: DEFAULT_ROSTERS.IND.batters[1],
        nextBatterIndex: 2,
        bowler: DEFAULT_ROSTERS.AUS.bowlers[0],
        bowlerIndex: 0,
      },
    };

    const rosters = meta.rosters ?? DEFAULT_ROSTERS;

    // If an always-live demo match completed, cycle cleanly into a fresh match
    // while keeping seq strictly increasing forever (competition contract!).
    if (match.status === MatchStatus.completed) {
      if (!match.isDemo && !options?.forceRestartIfCompleted) {
        return { skipped: true as const, reason: 'match_completed' };
      }

      const nextCycle = match.cycleCount + 1;
      await tx.ball.deleteMany({ where: { matchId } });
      await tx.innings.deleteMany({ where: { matchId } });
      await tx.innings.create({
        data: {
          matchId,
          inningsNumber: 1,
          battingTeam: match.teamAShort,
          bowlingTeam: match.teamBShort,
          status: InningsStatus.active,
        },
      });

      const batRoster = rosters[match.teamAShort] ?? DEFAULT_ROSTERS.IND;
      const bowlRoster = rosters[match.teamBShort] ?? DEFAULT_ROSTERS.AUS;
      const resetState: ActiveMatchState = {
        striker: batRoster.batters[0],
        nonStriker: batRoster.batters[1],
        nextBatterIndex: 2,
        bowler: bowlRoster.bowlers[0],
        bowlerIndex: 0,
      };

      match = await tx.match.update({
        where: { id: matchId },
        data: {
          status: MatchStatus.live,
          currentInnings: 1,
          targetRuns: null,
          resultText: null,
          cycleCount: nextCycle,
          metadata: { rosters, activeState: resetState } as unknown as Prisma.InputJsonValue,
        },
        include: { innings: { orderBy: { inningsNumber: 'asc' } } },
      });

      await tx.matchEvent.create({
        data: {
          matchId,
          type: 'demo_cycle_reset',
          severity: 'info',
          message: `Demo match restarted for Cycle #${nextCycle} (sequence continues at ${match.currentSeq + 1}).`,
        },
      });
    }

    let currentInnings = match.innings.find((i) => i.inningsNumber === match.currentInnings);
    if (!currentInnings) {
      currentInnings = await tx.innings.create({
        data: {
          matchId,
          inningsNumber: 1,
          battingTeam: match.teamAShort,
          bowlingTeam: match.teamBShort,
          status: InningsStatus.active,
        },
      });
    }

    const battingRoster = rosters[currentInnings.battingTeam] ?? DEFAULT_ROSTERS.IND;
    const bowlingRoster = rosters[currentInnings.bowlingTeam] ?? DEFAULT_ROSTERS.AUS;
    const state: ActiveMatchState = {
      ...(meta.activeState ?? {
        striker: battingRoster.batters[0],
        nonStriker: battingRoster.batters[1],
        nextBatterIndex: 2,
        bowler: bowlingRoster.bowlers[0],
        bowlerIndex: 0,
      }),
    };

    const outcome = weightedOutcome();
    const legal = isLegalDelivery(outcome.extraType);
    const totalRuns = outcome.runsOffBat + outcome.extraRuns;
    const slot = getNextDeliverySlot(currentInnings.legalBalls, legal);
    const nextSeq = match.currentSeq + 1;

    const scoreAfter = currentInnings.totalRuns + totalRuns;
    const wicketsAfter = outcome.isWicket ? Math.min(10, currentInnings.wickets + 1) : currentInnings.wickets;
    const extrasAfter = currentInnings.extras + outcome.extraRuns;
    const shortCommentary = composeShortCommentary({
      batter: state.striker,
      bowler: state.bowler,
      runsOffBat: outcome.runsOffBat,
      extraRuns: outcome.extraRuns,
      extraType: outcome.extraType,
      isWicket: outcome.isWicket,
      wicketType: outcome.wicketType,
    });

    const ball = await tx.ball.create({
      data: {
        matchId,
        inningsId: currentInnings.id,
        inningsNumber: currentInnings.inningsNumber,
        seq: nextSeq,
        overNumber: slot.overNumber,
        ballInOver: slot.ballInOver,
        isLegal: legal,
        batterName: state.striker,
        nonStrikerName: state.nonStriker,
        bowlerName: state.bowler,
        runsOffBat: outcome.runsOffBat,
        extraRuns: outcome.extraRuns,
        extraType: outcome.extraType,
        totalRuns,
        isBoundary: outcome.isBoundary,
        isWicket: outcome.isWicket,
        wicketType: outcome.wicketType,
        dismissedBatter: outcome.isWicket ? state.striker : null,
        scoreAfter,
        wicketsAfter,
        legalBallsAfter: slot.legalBallsAfter,
        shortCommentary,
      },
      include: { aiCommentary: true },
    });

    // Advance strike & batter/bowler state
    let nextStriker = state.striker;
    let nextNonStriker = state.nonStriker;
    let nextBatterIndex = state.nextBatterIndex;
    let nextBowler = state.bowler;
    let nextBowlerIndex = state.bowlerIndex;

    if (outcome.isWicket && wicketsAfter < 10) {
      nextStriker = battingRoster.batters[nextBatterIndex] ?? `Batter ${nextBatterIndex + 1}`;
      nextBatterIndex += 1;
    } else if (outcome.runsOffBat % 2 === 1) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }

    const overCompleted = legal && slot.legalBallsAfter % 6 === 0;
    if (overCompleted) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
      nextBowlerIndex = (nextBowlerIndex + 1) % bowlingRoster.bowlers.length;
      nextBowler = bowlingRoster.bowlers[nextBowlerIndex];
    }

    // Check innings / match completion
    const maxLegalBalls = match.oversLimit * 6;
    let inningsEnded = wicketsAfter >= 10 || slot.legalBallsAfter >= maxLegalBalls;
    let matchEnded = false;
    let nextInningsNumber = match.currentInnings;
    let nextTarget = match.targetRuns;
    let resultText: string | null = match.resultText;

    if (currentInnings.inningsNumber === 2 && match.targetRuns && scoreAfter >= match.targetRuns) {
      inningsEnded = true;
      matchEnded = true;
      resultText = `${currentInnings.battingTeam} won by ${10 - wicketsAfter} wicket(s).`;
    } else if (inningsEnded && currentInnings.inningsNumber === 2) {
      matchEnded = true;
      if (match.targetRuns && scoreAfter === match.targetRuns - 1) {
        resultText = 'Match tied!';
      } else if (match.targetRuns) {
        resultText = `${currentInnings.bowlingTeam} won by ${match.targetRuns - 1 - scoreAfter} run(s).`;
      }
    }

    await tx.innings.update({
      where: { id: currentInnings.id },
      data: {
        totalRuns: scoreAfter,
        wickets: wicketsAfter,
        legalBalls: slot.legalBallsAfter,
        extras: extrasAfter,
        ...(inningsEnded ? { status: InningsStatus.completed, endedAt: new Date() } : {}),
      },
    });

    let updatedActiveState: ActiveMatchState = {
      striker: nextStriker,
      nonStriker: nextNonStriker,
      nextBatterIndex,
      bowler: nextBowler,
      bowlerIndex: nextBowlerIndex,
    };

    if (inningsEnded && currentInnings.inningsNumber === 1) {
      nextInningsNumber = 2;
      nextTarget = scoreAfter + 1;
      await tx.innings.create({
        data: {
          matchId,
          inningsNumber: 2,
          battingTeam: match.teamBShort,
          bowlingTeam: match.teamAShort,
          status: InningsStatus.active,
        },
      });
      const secondBat = rosters[match.teamBShort] ?? DEFAULT_ROSTERS.AUS;
      const secondBowl = rosters[match.teamAShort] ?? DEFAULT_ROSTERS.IND;
      updatedActiveState = {
        striker: secondBat.batters[0],
        nonStriker: secondBat.batters[1],
        nextBatterIndex: 2,
        bowler: secondBowl.bowlers[0],
        bowlerIndex: 0,
      };
    }

    await tx.match.update({
      where: { id: matchId },
      data: {
        currentSeq: nextSeq,
        currentInnings: nextInningsNumber,
        targetRuns: nextTarget,
        status: matchEnded ? MatchStatus.completed : MatchStatus.live,
        resultText,
        metadata: { rosters, activeState: updatedActiveState } as unknown as Prisma.InputJsonValue,
      },
    });

    if (outcome.isWicket) {
      await tx.matchEvent.create({
        data: {
          matchId,
          type: 'wicket',
          severity: 'info',
          message: `${outcome.wicketType || 'Wicket'}: ${state.striker} b ${state.bowler} (${scoreAfter}/${wicketsAfter})`,
          payload: { seq: nextSeq, over: `${slot.overNumber - 1}.${slot.ballInOver}` },
        },
      });
    }

    return {
      skipped: false as const,
      ball,
      matchTitle: match.title,
      battingTeam: currentInnings.battingTeam,
      bowlingTeam: currentInnings.bowlingTeam,
      overCompleted,
      inningsNumber: currentInnings.inningsNumber,
      overNumber: slot.overNumber,
      matchEnded,
    };
  });

  if (result.skipped) {
    return result;
  }

  const serialized = serializeBall(result.ball);

  // Publish AFTER transaction commits — strictly adhering to competition invariant.
  await eventBus.publish({
    type: 'ball',
    seq: result.ball.seq,
    matchId,
    data: serialized,
  });

  // Score predictions asynchronously once the over completes.
  if (result.overCompleted) {
    scoreCompletedOver(matchId, result.inningsNumber, result.overNumber).catch((err) => {
      logger.error('Failed to score completed over predictions', {
        matchId,
        inningsNumber: result.inningsNumber,
        overNumber: result.overNumber,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // Generate AI commentary asynchronously and idempotently so it NEVER blocks ball broadcast.
  void generateAndSaveCommentary({
    ballId: result.ball.id,
    matchId,
    seq: result.ball.seq,
    matchTitle: result.matchTitle,
    battingTeam: result.battingTeam,
    bowlingTeam: result.bowlingTeam,
    inningsNumber: result.inningsNumber,
    overNumber: result.overNumber,
    ballInOver: result.ball.ballInOver,
    batterName: result.ball.batterName,
    bowlerName: result.ball.bowlerName,
    runsOffBat: result.ball.runsOffBat,
    extraRuns: result.ball.extraRuns,
    extraType: result.ball.extraType,
    totalRuns: result.ball.totalRuns,
    isWicket: result.ball.isWicket,
    wicketType: result.ball.wicketType,
    scoreAfter: result.ball.scoreAfter,
    wicketsAfter: result.ball.wicketsAfter,
    shortCommentary: result.ball.shortCommentary,
  });

  return { skipped: false as const, ball: serialized };
}

/**
 * Idempotent async commentary writer.
 * - Never generates duplicate AI commentary when status is already `generated`.
 * - Persists `pending` state while Gemini is in-flight so UI distinguishes states.
 * - Never throws or affects committed deliveries/scores.
 */
export async function generateAndSaveCommentary(params: {
  ballId: string;
  matchId: string;
  seq: number;
  isDemo?: boolean;
  matchTitle: string;
  battingTeam: string;
  bowlingTeam: string;
  inningsNumber: number;
  overNumber: number;
  ballInOver: number;
  batterName: string;
  bowlerName: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: ExtraType;
  totalRuns: number;
  isWicket: boolean;
  wicketType: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  shortCommentary: string;
}) {
  try {
    const existing = await prisma.aICommentary.findUnique({
      where: { ballId: params.ballId },
    });
    if (existing && (existing.status === CommentaryStatus.generated || existing.provider === 'deterministic-demo')) {
      return existing;
    }

    // Never consume Gemini API quota for SIMULATED_DEMO matches.
    let isSimulatedMatch = params.isDemo;
    if (isSimulatedMatch === undefined) {
      const m = await prisma.match.findUnique({
        where: { id: params.matchId },
        select: { isDemo: true, providerName: true },
      });
      isSimulatedMatch = Boolean(m?.isDemo || m?.providerName === 'demo-simulator');
    }

    if (isSimulatedMatch) {
      const savedDemo = await prisma.aICommentary.upsert({
        where: { ballId: params.ballId },
        update: {},
        create: {
          ballId: params.ballId,
          text: params.shortCommentary,
          provider: 'deterministic-demo',
          status: CommentaryStatus.fallback,
          error: null,
        },
      });

      await eventBus.publish({
        type: 'commentary',
        matchId: params.matchId,
        ballId: params.ballId,
        seq: params.seq,
        data: {
          ballId: params.ballId,
          seq: params.seq,
          text: savedDemo.text,
          provider: savedDemo.provider,
          status: savedDemo.status,
          error: savedDemo.error,
        },
      });
      return savedDemo;
    }

    if (env.GEMINI_API_KEY.trim()) {
      await prisma.aICommentary.upsert({
        where: { ballId: params.ballId },
        update: {},
        create: {
          ballId: params.ballId,
          text: params.shortCommentary,
          provider: env.GEMINI_MODEL,
          status: CommentaryStatus.pending,
        },
      });
    }

    const commentary = await generateBallCommentary(params);

    const saved = await prisma.aICommentary.upsert({
      where: { ballId: params.ballId },
      update: {
        text: commentary.text,
        provider: commentary.provider,
        status: commentary.status,
        error: commentary.error ?? null,
      },
      create: {
        ballId: params.ballId,
        text: commentary.text,
        provider: commentary.provider,
        status: commentary.status,
        error: commentary.error ?? null,
      },
    });

    await eventBus.publish({
      type: 'commentary',
      matchId: params.matchId,
      ballId: params.ballId,
      seq: params.seq,
      data: {
        ballId: params.ballId,
        seq: params.seq,
        text: saved.text,
        provider: saved.provider,
        status: saved.status,
        error: saved.error,
      },
    });

    return saved;
  } catch (err) {
    logger.warn('Async AI commentary failed', {
      ballId: params.ballId,
      err: err instanceof Error ? err.message : String(err),
    });
    return prisma.aICommentary
      .upsert({
        where: { ballId: params.ballId },
        update: {
          text: params.shortCommentary,
          provider: 'fallback',
          status: CommentaryStatus.fallback,
          error: 'AI commentary unavailable',
        },
        create: {
          ballId: params.ballId,
          text: params.shortCommentary,
          provider: 'fallback',
          status: CommentaryStatus.fallback,
          error: 'AI commentary unavailable',
        },
      })
      .catch(() => null);
  }
}

export interface ManualDeliveryInput {
  striker: string;
  nonStriker: string;
  bowler: string;
  runsOffBat: number;
  extraType: ExtraType;
  extraRuns: number;
  isWicket: boolean;
  wicketType?: string | null;
  expectedSeq?: number;
  actorEmail?: string;
}

/**
 * Records a single admin-verified manual delivery inside a row-locked DB transaction.
 * Reuses the exact same cricket engine, sequence monotonicity, event bus broadcast,
 * prediction scoring, and async commentary pipeline as the simulator.
 */
export async function recordManualDelivery(matchId: string, input: ManualDeliveryInput) {
  const striker = input.striker.trim();
  const nonStriker = input.nonStriker.trim();
  const bowler = input.bowler.trim();

  if (!striker || !nonStriker || !bowler) {
    throw new HttpError(400, 'Striker, non-striker, and bowler are required.');
  }
  if (striker.toLowerCase() === nonStriker.toLowerCase()) {
    throw new HttpError(400, 'Striker and non-striker must be different batters.');
  }
  if (input.runsOffBat < 0 || input.runsOffBat > 6) {
    throw new HttpError(400, 'Runs off bat must be between 0 and 6.');
  }
  if (input.extraRuns < 0 || input.extraRuns > 6) {
    throw new HttpError(400, 'Extra runs must be between 0 and 6.');
  }
  if (input.extraType === ExtraType.none && input.extraRuns > 0) {
    throw new HttpError(400, 'Extra runs must be 0 when extra type is none.');
  }
  if ((input.extraType === ExtraType.wide || input.extraType === ExtraType.noball) && input.extraRuns < 1) {
    throw new HttpError(400, 'Wide and no-ball deliveries require at least 1 extra run.');
  }
  if ((input.extraType === ExtraType.wide || input.extraType === ExtraType.bye || input.extraType === ExtraType.legbye) && input.runsOffBat > 0) {
    throw new HttpError(400, 'Bat runs must be 0 for wide, bye, or leg-bye deliveries.');
  }
  const wicketType = input.isWicket ? (input.wicketType?.trim() || 'bowled') : null;
  if (input.isWicket && input.extraType === ExtraType.noball && wicketType !== 'run out') {
    throw new HttpError(400, 'Only run out dismissals are allowed on a no-ball.');
  }
  if (input.isWicket && input.extraType === ExtraType.wide && wicketType !== 'stumped' && wicketType !== 'run out') {
    throw new HttpError(400, 'Only stumped or run out dismissals are allowed on a wide.');
  }

  const result = await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM matches WHERE id = ${matchId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new HttpError(404, 'Match not found');
    }

    const match = await tx.match.findUniqueOrThrow({
      where: { id: matchId },
      include: { innings: { orderBy: { inningsNumber: 'asc' } } },
    });

    if (match.status !== MatchStatus.live) {
      throw new HttpError(409, `Cannot score delivery: match status is ${match.status} (must be live).`);
    }
    if (input.expectedSeq !== undefined && match.currentSeq !== input.expectedSeq) {
      throw new HttpError(
        409,
        `Match state advanced (expected seq #${input.expectedSeq}, current seq #${match.currentSeq}). Refresh and retry.`,
        'STALE_SEQUENCE'
      );
    }

    let currentInnings = match.innings.find((i) => i.inningsNumber === match.currentInnings);
    if (!currentInnings) {
      currentInnings = await tx.innings.create({
        data: {
          matchId,
          inningsNumber: 1,
          battingTeam: match.teamAShort,
          bowlingTeam: match.teamBShort,
          status: InningsStatus.active,
        },
      });
    }

    const meta = (match.metadata as unknown as MatchMetadata | null) ?? {
      rosters: DEFAULT_ROSTERS,
      activeState: { striker, nonStriker, nextBatterIndex: 2, bowler, bowlerIndex: 0 },
    };
    const rosters = meta.rosters ?? DEFAULT_ROSTERS;

    const legal = isLegalDelivery(input.extraType);
    const totalRuns = input.runsOffBat + input.extraRuns;
    const slot = getNextDeliverySlot(currentInnings.legalBalls, legal);
    const nextSeq = match.currentSeq + 1;
    const scoreAfter = currentInnings.totalRuns + totalRuns;
    const wicketsAfter = input.isWicket ? Math.min(10, currentInnings.wickets + 1) : currentInnings.wickets;
    const extrasAfter = currentInnings.extras + input.extraRuns;
    const isBoundary = input.runsOffBat === 4 || input.runsOffBat === 6;

    const shortCommentary = composeShortCommentary({
      batter: striker,
      bowler,
      runsOffBat: input.runsOffBat,
      extraRuns: input.extraRuns,
      extraType: input.extraType,
      isWicket: input.isWicket,
      wicketType,
    });

    const ball = await tx.ball.create({
      data: {
        matchId,
        inningsId: currentInnings.id,
        inningsNumber: currentInnings.inningsNumber,
        seq: nextSeq,
        overNumber: slot.overNumber,
        ballInOver: slot.ballInOver,
        isLegal: legal,
        batterName: striker,
        nonStrikerName: nonStriker,
        bowlerName: bowler,
        runsOffBat: input.runsOffBat,
        extraRuns: input.extraRuns,
        extraType: input.extraType,
        totalRuns,
        isBoundary,
        isWicket: input.isWicket,
        wicketType,
        dismissedBatter: input.isWicket ? striker : null,
        scoreAfter,
        wicketsAfter,
        legalBallsAfter: slot.legalBallsAfter,
        shortCommentary,
      },
      include: { aiCommentary: true },
    });

    let nextStriker = striker;
    let nextNonStriker = nonStriker;
    let nextBowler = bowler;
    const oddRun = input.runsOffBat % 2 === 1;
    if (oddRun) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }
    const overCompleted = legal && slot.legalBallsAfter % 6 === 0;
    if (overCompleted) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }

    const maxLegalBalls = match.oversLimit * 6;
    let inningsEnded = wicketsAfter >= 10 || slot.legalBallsAfter >= maxLegalBalls;
    let matchEnded = false;
    let nextInningsNumber = match.currentInnings;
    let nextTarget = match.targetRuns;
    let resultText: string | null = match.resultText;

    if (currentInnings.inningsNumber === 2 && match.targetRuns && scoreAfter >= match.targetRuns) {
      inningsEnded = true;
      matchEnded = true;
      resultText = `${currentInnings.battingTeam} won by ${10 - wicketsAfter} wicket(s).`;
    } else if (inningsEnded && currentInnings.inningsNumber === 2) {
      matchEnded = true;
      if (match.targetRuns && scoreAfter === match.targetRuns - 1) {
        resultText = 'Match tied!';
      } else if (match.targetRuns) {
        resultText = `${currentInnings.bowlingTeam} won by ${match.targetRuns - 1 - scoreAfter} run(s).`;
      }
    }

    await tx.innings.update({
      where: { id: currentInnings.id },
      data: {
        totalRuns: scoreAfter,
        wickets: wicketsAfter,
        legalBalls: slot.legalBallsAfter,
        extras: extrasAfter,
        ...(inningsEnded ? { status: InningsStatus.completed, endedAt: new Date() } : {}),
      },
    });

    const updatedActiveState: ActiveMatchState = {
      striker: nextStriker,
      nonStriker: nextNonStriker,
      nextBatterIndex: meta.activeState?.nextBatterIndex ?? 2,
      bowler: nextBowler,
      bowlerIndex: meta.activeState?.bowlerIndex ?? 0,
    };

    if (inningsEnded && currentInnings.inningsNumber === 1) {
      nextInningsNumber = 2;
      nextTarget = scoreAfter + 1;
      await tx.innings.create({
        data: {
          matchId,
          inningsNumber: 2,
          battingTeam: match.teamBShort,
          bowlingTeam: match.teamAShort,
          status: InningsStatus.active,
        },
      });
    }

    await tx.match.update({
      where: { id: matchId },
      data: {
        currentSeq: nextSeq,
        currentInnings: nextInningsNumber,
        targetRuns: nextTarget,
        status: matchEnded ? MatchStatus.completed : MatchStatus.live,
        resultText,
        metadata: { rosters, activeState: updatedActiveState } as unknown as Prisma.InputJsonValue,
      },
    });

    await tx.matchEvent.create({
      data: {
        matchId,
        type: 'admin_manual_delivery',
        severity: 'info',
        message: `Admin ${input.actorEmail ?? 'unknown'} scored seq #${nextSeq}: ${bowler} to ${striker} (${totalRuns}${input.isWicket ? ' W' : ''}).`,
      },
    });

    return {
      ball,
      matchTitle: match.title,
      battingTeam: currentInnings.battingTeam,
      bowlingTeam: currentInnings.bowlingTeam,
      overCompleted,
      inningsNumber: currentInnings.inningsNumber,
      overNumber: slot.overNumber,
      matchEnded,
    };
  });

  const serialized = serializeBall(result.ball);

  await eventBus.publish({
    type: 'ball',
    seq: result.ball.seq,
    matchId,
    data: serialized,
  });

  if (result.overCompleted) {
    scoreCompletedOver(matchId, result.inningsNumber, result.overNumber).catch((err) => {
      logger.error('Failed to score completed over predictions', {
        matchId,
        inningsNumber: result.inningsNumber,
        overNumber: result.overNumber,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  void generateAndSaveCommentary({
    ballId: result.ball.id,
    matchId,
    seq: result.ball.seq,
    matchTitle: result.matchTitle,
    battingTeam: result.battingTeam,
    bowlingTeam: result.bowlingTeam,
    inningsNumber: result.inningsNumber,
    overNumber: result.overNumber,
    ballInOver: result.ball.ballInOver,
    batterName: result.ball.batterName,
    bowlerName: result.ball.bowlerName,
    runsOffBat: result.ball.runsOffBat,
    extraRuns: result.ball.extraRuns,
    extraType: result.ball.extraType,
    totalRuns: result.ball.totalRuns,
    isWicket: result.ball.isWicket,
    wicketType: result.ball.wicketType,
    scoreAfter: result.ball.scoreAfter,
    wicketsAfter: result.ball.wicketsAfter,
    shortCommentary: result.ball.shortCommentary,
  });

  return { ball: serialized, matchEnded: result.matchEnded };
}
