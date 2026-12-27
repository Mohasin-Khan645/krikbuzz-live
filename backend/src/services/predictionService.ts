import { PredictionBucket } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError } from '../middleware/errorHandler.js';
import { bucketEnumToLabel, bucketLabelToEnum, scorePrediction } from './cricketEngine.js';
import { eventBus } from '../lib/pubsub.js';

export async function getCurrentOverStatus(matchId: string): Promise<{
  currentInnings: number;
  currentOver: number;
  legalBallsInCurrentOver: number;
  nextPredictableOver: number;
  matchStatus: string;
}> {
  const match = await prisma.match.findUnique({ where: { id: matchId } });
  if (!match) throw new HttpError(404, 'Match not found');

  const innings = await prisma.innings.findUnique({
    where: { matchId_inningsNumber: { matchId, inningsNumber: match.currentInnings } },
  });

  const legalBalls = innings?.legalBalls ?? 0;
  // Over 1 is active when legalBalls is 0..5. Once legalBalls === 6, Over 2 is active.
  const currentOver = Math.floor(legalBalls / 6) + 1;
  const legalBallsInCurrentOver = legalBalls % 6;
  const nextPredictableOver = currentOver + 1;

  return {
    currentInnings: match.currentInnings,
    currentOver,
    legalBallsInCurrentOver,
    nextPredictableOver,
    matchStatus: match.status,
  };
}

export async function submitPrediction(input: {
  userId: string;
  matchId: string;
  innings: number;
  over: number;
  bucket: '0-5' | '6-10' | '11+';
}) {
  const match = await prisma.match.findUnique({ where: { id: input.matchId } });
  if (!match) {
    throw new HttpError(404, 'Match not found');
  }

  if (
    match.status === 'completed' ||
    match.status === 'abandoned' ||
    match.status === 'cancelled' ||
    match.status === 'postponed'
  ) {
    throw new HttpError(409, `Predictions are locked: this match is ${match.status}`, 'PREDICTION_LOCKED');
  }

  if (input.over < 1 || input.over > match.oversLimit) {
    throw new HttpError(400, `Over must be between 1 and ${match.oversLimit}`);
  }

  if (input.innings !== 1 && input.innings !== 2) {
    throw new HttpError(400, 'Innings must be 1 or 2');
  }

  // Enforce server-side locking: cannot predict an innings that has passed or started over.
  if (input.innings < match.currentInnings) {
    throw new HttpError(409, 'Predictions are locked: this innings is already complete', 'PREDICTION_LOCKED');
  }

  const inningsRecord = await prisma.innings.findUnique({
    where: {
      matchId_inningsNumber: {
        matchId: input.matchId,
        inningsNumber: input.innings,
      },
    },
  });

  if (inningsRecord) {
    // An over begins the moment any delivery (legal or illegal) is bowled in that over.
    const startedBall = await prisma.ball.findFirst({
      where: {
        matchId: input.matchId,
        inningsNumber: input.innings,
        overNumber: input.over,
      },
      select: { id: true },
    });

    const currentOver = Math.floor(inningsRecord.legalBalls / 6) + 1;
    if (startedBall || input.over < currentOver || (input.over === currentOver && inningsRecord.legalBalls > 0)) {
      throw new HttpError(
        409,
        `Predictions for Innings ${input.innings}, Over ${input.over} are locked because the over has already started.`,
        'PREDICTION_LOCKED'
      );
    }
    if (input.over === currentOver && inningsRecord.legalBalls === 0 && input.over === 1) {
      // Allow predicting over 1 before the very first ball is bowled.
    }
  }

  // Check duplicate prediction explicitly for clear 409 message
  const existing = await prisma.prediction.findUnique({
    where: {
      userId_matchId_inningsNumber_overNumber: {
        userId: input.userId,
        matchId: input.matchId,
        inningsNumber: input.innings,
        overNumber: input.over,
      },
    },
  });

  if (existing) {
    throw new HttpError(
      409,
      `You have already submitted a prediction for Innings ${input.innings}, Over ${input.over}.`,
      'DUPLICATE_PREDICTION'
    );
  }

  const bucketEnum = bucketLabelToEnum(input.bucket);

  const created = await prisma.prediction.create({
    data: {
      userId: input.userId,
      matchId: input.matchId,
      inningsNumber: input.innings,
      overNumber: input.over,
      bucket: bucketEnum,
    },
  });

  return {
    id: created.id,
    matchId: created.matchId,
    innings: created.inningsNumber,
    over: created.overNumber,
    bucket: bucketEnumToLabel(created.bucket),
    createdAt: created.createdAt,
  };
}

/**
 * Scores all unscored predictions for a completed over atomically.
 * Called inside or immediately after the ball transaction that finishes the over.
 */
export async function scoreCompletedOver(matchId: string, inningsNumber: number, overNumber: number): Promise<number> {
  const overBalls = await prisma.ball.findMany({
    where: { matchId, inningsNumber, overNumber },
    select: { totalRuns: true },
  });

  if (overBalls.length === 0) return 0;

  const actualRuns = overBalls.reduce((sum, b) => sum + b.totalRuns, 0);

  const pendingPredictions = await prisma.prediction.findMany({
    where: {
      matchId,
      inningsNumber,
      overNumber,
      result: null,
    },
    include: { user: { select: { name: true } } },
  });

  if (pendingPredictions.length === 0) return 0;

  let scoredCount = 0;
  await prisma.$transaction(async (tx) => {
    for (const pred of pendingPredictions) {
      const { actualBucket, points } = scorePrediction(pred.bucket as PredictionBucket, actualRuns);
      await tx.predictionResult.upsert({
        where: { predictionId: pred.id },
        update: {
          actualRuns,
          actualBucket,
          pointsAwarded: points,
        },
        create: {
          predictionId: pred.id,
          actualRuns,
          actualBucket,
          pointsAwarded: points,
        },
      });
      scoredCount += 1;
    }

    await tx.matchEvent.create({
      data: {
        matchId,
        type: 'predictions_scored',
        severity: 'info',
        message: `Scored ${scoredCount} prediction(s) for Innings ${inningsNumber}, Over ${overNumber} (${actualRuns} runs).`,
        payload: { inningsNumber, overNumber, actualRuns, scoredCount },
      },
    });
  });

  await eventBus.publish({
    type: 'prediction_scored',
    matchId,
    innings: inningsNumber,
    over: overNumber,
    data: { actualRuns, scoredCount },
  });

  return scoredCount;
}

export async function getUserPredictions(userId: string, matchId: string) {
  const predictions = await prisma.prediction.findMany({
    where: { userId, matchId },
    include: { result: true },
    orderBy: [{ inningsNumber: 'desc' }, { overNumber: 'desc' }],
  });

  const totalPoints = predictions.reduce((sum, p) => sum + (p.result?.pointsAwarded ?? 0), 0);

  return {
    totalPoints,
    predictions: predictions.map((p) => ({
      id: p.id,
      innings: p.inningsNumber,
      over: p.overNumber,
      bucket: bucketEnumToLabel(p.bucket),
      createdAt: p.createdAt,
      result: p.result
        ? {
            actualRuns: p.result.actualRuns,
            actualBucket: bucketEnumToLabel(p.result.actualBucket),
            pointsAwarded: p.result.pointsAwarded,
            scoredAt: p.result.scoredAt,
          }
        : null,
    })),
  };
}

export async function getLeaderboard(matchId: string) {
  const match = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
  if (!match) throw new HttpError(404, 'Match not found');

  const rows = await prisma.prediction.findMany({
    where: { matchId },
    include: {
      user: { select: { id: true, name: true, role: true } },
      result: true,
    },
  });

  const byUser = new Map<
    string,
    {
      userId: string;
      name: string;
      points: number;
      predictionsCount: number;
      scoredCount: number;
      exactHits: number;
      adjacentHits: number;
    }
  >();

  for (const row of rows) {
    const entry = byUser.get(row.userId) ?? {
      userId: row.userId,
      name: row.user.name,
      points: 0,
      predictionsCount: 0,
      scoredCount: 0,
      exactHits: 0,
      adjacentHits: 0,
    };
    entry.predictionsCount += 1;
    if (row.result) {
      entry.scoredCount += 1;
      entry.points += row.result.pointsAwarded;
      if (row.result.pointsAwarded === 10) entry.exactHits += 1;
      if (row.result.pointsAwarded === 3) entry.adjacentHits += 1;
    }
    byUser.set(row.userId, entry);
  }

  const leaderboard = Array.from(byUser.values())
    .sort((a, b) => b.points - a.points || b.exactHits - a.exactHits || a.name.localeCompare(b.name))
    .map((entry, idx) => ({
      rank: idx + 1,
      ...entry,
    }));

  return leaderboard;
}
