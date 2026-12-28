import { and, desc, eq, isNull } from 'drizzle-orm';
import type { Env } from '../types/env.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { balls, innings, matchEvents, matches, predictionResults, predictions, users } from '../db/schema.js';
import { HttpError } from '../utils/http.js';
import { broadcastMatchEvent } from '../utils/realtime.js';
import { bucketEnumToLabel, scorePrediction } from './cricketEngine.js';

export async function getCurrentOverStatus(env: Env, matchId: string): Promise<{
  currentInnings: number;
  currentOver: number;
  legalBallsInCurrentOver: number;
  nextPredictableOver: number;
  matchStatus: string;
}> {
  const db = createDb(env.DB);
  const match = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
  if (!match) throw new HttpError(404, 'Match not found');

  const inn = (
    await db
      .select()
      .from(innings)
      .where(and(eq(innings.matchId, matchId), eq(innings.inningsNumber, match.currentInnings)))
      .limit(1)
  )[0];

  const legalBalls = inn?.legalBalls ?? 0;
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

export async function submitPrediction(
  env: Env,
  input: {
    userId: string;
    matchId: string;
    innings: number;
    over: number;
    bucket: '0-5' | '6-10' | '11+';
  }
) {
  const db = createDb(env.DB);
  const match = (await db.select().from(matches).where(eq(matches.id, input.matchId)).limit(1))[0];
  if (!match) throw new HttpError(404, 'Match not found');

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
  if (input.innings < match.currentInnings) {
    throw new HttpError(409, 'Predictions are locked: this innings is already complete', 'PREDICTION_LOCKED');
  }

  const inningsRecord = (
    await db
      .select()
      .from(innings)
      .where(and(eq(innings.matchId, input.matchId), eq(innings.inningsNumber, input.innings)))
      .limit(1)
  )[0];

  if (inningsRecord) {
    const startedBall = (
      await db
        .select({ id: balls.id })
        .from(balls)
        .where(
          and(
            eq(balls.matchId, input.matchId),
            eq(balls.inningsNumber, input.innings),
            eq(balls.overNumber, input.over)
          )
        )
        .limit(1)
    )[0];

    const currentOver = Math.floor(inningsRecord.legalBalls / 6) + 1;
    if (startedBall || input.over < currentOver || (input.over === currentOver && inningsRecord.legalBalls > 0)) {
      throw new HttpError(
        409,
        `Predictions for Innings ${input.innings}, Over ${input.over} are locked because the over has already started.`,
        'PREDICTION_LOCKED'
      );
    }
  }

  const existing = (
    await db
      .select({ id: predictions.id })
      .from(predictions)
      .where(
        and(
          eq(predictions.userId, input.userId),
          eq(predictions.matchId, input.matchId),
          eq(predictions.inningsNumber, input.innings),
          eq(predictions.overNumber, input.over)
        )
      )
      .limit(1)
  )[0];

  if (existing) {
    throw new HttpError(
      409,
      `You have already submitted a prediction for Innings ${input.innings}, Over ${input.over}.`,
      'DUPLICATE_PREDICTION'
    );
  }

  const id = generateId();
  const createdAt = nowIso();
  await db.insert(predictions).values({
    id,
    userId: input.userId,
    matchId: input.matchId,
    inningsNumber: input.innings,
    overNumber: input.over,
    bucket: input.bucket,
    createdAt,
  });

  return {
    id,
    matchId: input.matchId,
    innings: input.innings,
    over: input.over,
    bucket: input.bucket,
    createdAt,
  };
}

/**
 * Scores all unscored predictions for a completed over atomically via D1 batch().
 * Broadcasts `prediction_scored` event to MatchRoomDO (also journaled in non-ball events).
 */
export async function scoreCompletedOver(
  env: Env,
  matchId: string,
  inningsNumber: number,
  overNumber: number
): Promise<number> {
  const db = createDb(env.DB);
  const overBalls = await db
    .select({ totalRuns: balls.totalRuns })
    .from(balls)
    .where(and(eq(balls.matchId, matchId), eq(balls.inningsNumber, inningsNumber), eq(balls.overNumber, overNumber)));

  if (overBalls.length === 0) return 0;
  const actualRuns = overBalls.reduce((sum, b) => sum + b.totalRuns, 0);

  const pending = await db
    .select({ id: predictions.id, bucket: predictions.bucket })
    .from(predictions)
    .leftJoin(predictionResults, eq(predictionResults.predictionId, predictions.id))
    .where(
      and(
        eq(predictions.matchId, matchId),
        eq(predictions.inningsNumber, inningsNumber),
        eq(predictions.overNumber, overNumber),
        isNull(predictionResults.id)
      )
    );

  if (pending.length === 0) return 0;

  const now = nowIso();
  const stmts: D1PreparedStatement[] = pending.map((pred) => {
    const { actualBucket, points } = scorePrediction(pred.bucket, actualRuns);
    return env.DB.prepare(
      `INSERT INTO prediction_results (id, prediction_id, actual_runs, actual_bucket, points_awarded, scored_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(prediction_id) DO UPDATE SET
         actual_runs = excluded.actual_runs,
         actual_bucket = excluded.actual_bucket,
         points_awarded = excluded.points_awarded,
         scored_at = excluded.scored_at`
    ).bind(generateId(), pred.id, actualRuns, actualBucket, points, now);
  });

  stmts.push(
    env.DB.prepare(
      `INSERT INTO match_events (id, match_id, type, severity, message, payload, created_at)
       VALUES (?, ?, 'predictions_scored', 'info', ?, ?, ?)`
    ).bind(
      generateId(),
      matchId,
      `Scored ${pending.length} prediction(s) for Innings ${inningsNumber}, Over ${overNumber} (${actualRuns} runs).`,
      JSON.stringify({ inningsNumber, overNumber, actualRuns, scoredCount: pending.length }),
      now
    )
  );

  await env.DB.batch(stmts);

  await broadcastMatchEvent(env, matchId, {
    type: 'prediction_scored',
    matchId,
    innings: inningsNumber,
    over: overNumber,
    data: { actualRuns, scoredCount: pending.length },
  });

  return pending.length;
}

export async function getUserPredictions(env: Env, userId: string, matchId: string) {
  const db = createDb(env.DB);
  const rows = await db
    .select({
      pred: predictions,
      res: predictionResults,
    })
    .from(predictions)
    .leftJoin(predictionResults, eq(predictionResults.predictionId, predictions.id))
    .where(and(eq(predictions.userId, userId), eq(predictions.matchId, matchId)))
    .orderBy(desc(predictions.inningsNumber), desc(predictions.overNumber));

  const totalPoints = rows.reduce((sum, r) => sum + (r.res?.pointsAwarded ?? 0), 0);

  return {
    totalPoints,
    predictions: rows.map((r) => ({
      id: r.pred.id,
      innings: r.pred.inningsNumber,
      over: r.pred.overNumber,
      bucket: bucketEnumToLabel(r.pred.bucket),
      createdAt: r.pred.createdAt,
      result: r.res
        ? {
            actualRuns: r.res.actualRuns,
            actualBucket: bucketEnumToLabel(r.res.actualBucket),
            pointsAwarded: r.res.pointsAwarded,
            scoredAt: r.res.scoredAt,
          }
        : null,
    })),
  };
}

export async function getLeaderboard(env: Env, matchId: string) {
  const db = createDb(env.DB);
  const match = (
    await db.select({ id: matches.id }).from(matches).where(eq(matches.id, matchId)).limit(1)
  )[0];
  if (!match) throw new HttpError(404, 'Match not found');

  const rows = await db
    .select({
      userId: predictions.userId,
      name: users.name,
      pointsAwarded: predictionResults.pointsAwarded,
    })
    .from(predictions)
    .innerJoin(users, eq(users.id, predictions.userId))
    .leftJoin(predictionResults, eq(predictionResults.predictionId, predictions.id))
    .where(eq(predictions.matchId, matchId));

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
      name: row.name,
      points: 0,
      predictionsCount: 0,
      scoredCount: 0,
      exactHits: 0,
      adjacentHits: 0,
    };
    entry.predictionsCount += 1;
    if (row.pointsAwarded !== null && row.pointsAwarded !== undefined) {
      entry.scoredCount += 1;
      entry.points += row.pointsAwarded;
      if (row.pointsAwarded === 10) entry.exactHits += 1;
      if (row.pointsAwarded === 3) entry.adjacentHits += 1;
    }
    byUser.set(row.userId, entry);
  }

  return Array.from(byUser.values())
    .sort((a, b) => b.points - a.points || b.exactHits - a.exactHits || a.name.localeCompare(b.name))
    .map((entry, idx) => ({ rank: idx + 1, ...entry }));
}
