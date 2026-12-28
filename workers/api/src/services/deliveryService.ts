import { eq } from 'drizzle-orm';
import type { Env } from '../types/env.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { aiCommentaries, innings, matches } from '../db/schema.js';
import { cacheDelPrefix } from '../utils/cache.js';
import { HttpError } from '../utils/http.js';
import { allocateMatchSeq, broadcastMatchEvent, commitMatchBall, rollbackMatchSeq } from '../utils/realtime.js';
import { generateBallCommentary } from './aiService.js';
import { ExtraType, getNextDeliverySlot, isLegalDelivery } from './cricketEngine.js';
import { serializeBallRow, type ActiveMatchState } from './matchService.js';
import { scoreCompletedOver } from './predictionService.js';

interface Roster {
  name: string;
  short: string;
  flag: string;
  batters: string[];
  bowlers: string[];
}

interface MatchMetadata {
  rosters?: Record<string, Roster>;
  activeState?: ActiveMatchState;
  [key: string]: unknown;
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

function weightedOutcome() {
  const r = Math.random();
  if (r < 0.27) return { runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.59) return { runsOffBat: 1, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.71) return { runsOffBat: 2, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.73) return { runsOffBat: 3, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.84) return { runsOffBat: 4, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: true };
  if (r < 0.90) return { runsOffBat: 6, extraRuns: 0, extraType: ExtraType.none, isWicket: false, wicketType: null as string | null, isBoundary: true };
  if (r < 0.945) {
    const types = ['caught', 'bowled', 'lbw', 'caught behind', 'run out'];
    return {
      runsOffBat: 0,
      extraRuns: 0,
      extraType: ExtraType.none,
      isWicket: true,
      wicketType: types[Math.floor(Math.random() * types.length)],
      isBoundary: false,
    };
  }
  if (r < 0.97) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.985) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, isWicket: false, wicketType: null as string | null, isBoundary: false };
  if (r < 0.993) return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.legbye, isWicket: false, wicketType: null as string | null, isBoundary: false };
  return { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.bye, isWicket: false, wicketType: null as string | null, isBoundary: false };
}

export function composeShortCommentary(params: {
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

function parseMatchMeta(raw: unknown): MatchMetadata {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as MatchMetadata;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as MatchMetadata) : {};
    } catch {
      return {};
    }
  }
  return {};
}

export interface CommentaryJobPayload {
  type: 'ai_commentary';
  ballId: string;
  matchId: string;
  seq: number;
  isDemo: boolean;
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
}

/**
 * Idempotent async commentary writer — invoked by Cloudflare Queue consumer OR `ctx.waitUntil`.
 * Never generates Gemini requests for SIMULATED_DEMO matches.
 */
export async function generateAndSaveCommentary(env: Env, params: CommentaryJobPayload): Promise<void> {
  const db = createDb(env.DB);
  try {
    const existing = (
      await db.select().from(aiCommentaries).where(eq(aiCommentaries.ballId, params.ballId)).limit(1)
    )[0];
    if (existing && (existing.status === 'generated' || existing.provider === 'deterministic-demo')) {
      return;
    }

    const now = nowIso();
    if (params.isDemo) {
      await env.DB.prepare(
        `INSERT INTO ai_commentaries (id, ball_id, text, provider, status, error, created_at, updated_at)
         VALUES (?, ?, ?, 'deterministic-demo', 'fallback', NULL, ?, ?)
         ON CONFLICT(ball_id) DO NOTHING`
      )
        .bind(generateId(), params.ballId, params.shortCommentary, now, now)
        .run();

      await broadcastMatchEvent(env, params.matchId, {
        type: 'commentary',
        matchId: params.matchId,
        ballId: params.ballId,
        seq: params.seq,
        data: {
          ballId: params.ballId,
          seq: params.seq,
          text: params.shortCommentary,
          provider: 'deterministic-demo',
          status: 'fallback',
          error: null,
        },
      });
      return;
    }

    if (env.GEMINI_API_KEY?.trim()) {
      await env.DB.prepare(
        `INSERT INTO ai_commentaries (id, ball_id, text, provider, status, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)
         ON CONFLICT(ball_id) DO NOTHING`
      )
        .bind(generateId(), params.ballId, params.shortCommentary, env.GEMINI_MODEL || 'gemini', now, now)
        .run();
    }

    const result = await generateBallCommentary(env, params);
    const updatedAt = nowIso();
    await env.DB.prepare(
      `INSERT INTO ai_commentaries (id, ball_id, text, provider, status, error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ball_id) DO UPDATE SET
         text = excluded.text,
         provider = excluded.provider,
         status = excluded.status,
         error = excluded.error,
         updated_at = excluded.updated_at`
    )
      .bind(
        generateId(),
        params.ballId,
        result.text,
        result.provider,
        result.status,
        result.error ?? null,
        updatedAt,
        updatedAt
      )
      .run();

    await broadcastMatchEvent(env, params.matchId, {
      type: 'commentary',
      matchId: params.matchId,
      ballId: params.ballId,
      seq: params.seq,
      data: {
        ballId: params.ballId,
        seq: params.seq,
        text: result.text,
        provider: result.provider,
        status: result.status,
        error: result.error ?? null,
      },
    });
  } catch {
    const now = nowIso();
    await env.DB.prepare(
      `INSERT INTO ai_commentaries (id, ball_id, text, provider, status, error, created_at, updated_at)
       VALUES (?, ?, ?, 'fallback', 'fallback', 'AI commentary unavailable', ?, ?)
       ON CONFLICT(ball_id) DO UPDATE SET
         text = excluded.text,
         provider = 'fallback',
         status = 'fallback',
         error = 'AI commentary unavailable',
         updated_at = excluded.updated_at`
    )
      .bind(generateId(), params.ballId, params.shortCommentary, now, now)
      .run()
      .catch(() => {});
  }
}

async function dispatchCommentaryJob(
  env: Env,
  ctx: { waitUntil: (promise: Promise<unknown>) => void } | undefined,
  job: CommentaryJobPayload
): Promise<void> {
  if (env.JOBS_QUEUE) {
    try {
      await env.JOBS_QUEUE.send(job);
      return;
    } catch {
      // Fall back to waitUntil if queue send fails transiently
    }
  }
  const promise = generateAndSaveCommentary(env, job);
  if (ctx) {
    ctx.waitUntil(promise);
  } else {
    await promise;
  }
}

/**
 * Generates and persists ONE simulated delivery using the Stage C two-phase
 * MatchRoomDO sequence allocation <-> D1 db.batch() protocol.
 */
export async function simulateNextBall(
  env: Env,
  matchId: string,
  options?: { forceRestartIfCompleted?: boolean; executionCtx?: { waitUntil: (promise: Promise<unknown>) => void } }
) {
  const db = createDb(env.DB);
  const match = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
  if (!match) throw new HttpError(404, 'Match not found');

  const meta = parseMatchMeta(match.metadata);
  const rosters = meta.rosters ?? DEFAULT_ROSTERS;
  const isDemo = Boolean(match.isDemo || match.providerName === 'demo-simulator');

  let matchStatus = match.status;
  let currentInningsNumber = match.currentInnings;
  let targetRuns = match.targetRuns;
  let resultText = match.resultText;
  let cycleCount = match.cycleCount;
  let activeState = meta.activeState;

  if (matchStatus === 'completed') {
    if (!isDemo && !options?.forceRestartIfCompleted) {
      return { skipped: true as const, reason: 'match_completed' };
    }
    const nextCycle = cycleCount + 1;
    const batRoster = rosters[match.teamAShort] ?? DEFAULT_ROSTERS.IND;
    const bowlRoster = rosters[match.teamBShort] ?? DEFAULT_ROSTERS.AUS;
    const resetState: ActiveMatchState = {
      striker: batRoster.batters[0],
      nonStriker: batRoster.batters[1],
      nextBatterIndex: 2,
      bowler: bowlRoster.bowlers[0],
      bowlerIndex: 0,
    };
    const now = nowIso();
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM balls WHERE match_id = ?`).bind(matchId),
      env.DB.prepare(`DELETE FROM innings WHERE match_id = ?`).bind(matchId),
      env.DB.prepare(
        `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
         VALUES (?, ?, 1, ?, ?, 'active', ?)`
      ).bind(generateId(), matchId, match.teamAShort, match.teamBShort, now),
      env.DB.prepare(
        `UPDATE matches SET status = 'live', current_innings = 1, target_runs = NULL, result_text = NULL,
         cycle_count = ?, metadata = ?, updated_at = ? WHERE id = ?`
      ).bind(nextCycle, JSON.stringify({ ...meta, rosters, activeState: resetState }), now, matchId),
      env.DB.prepare(
        `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
         VALUES (?, ?, 'demo_cycle_reset', 'info', ?, ?)`
      ).bind(
        generateId(),
        matchId,
        `Demo match restarted for Cycle #${nextCycle} (sequence continues at ${match.currentSeq + 1}).`,
        now
      ),
    ]);
    matchStatus = 'live';
    currentInningsNumber = 1;
    targetRuns = null;
    resultText = null;
    cycleCount = nextCycle;
    activeState = resetState;
  }

  // Ensure active innings row exists
  const innRows = await db.select().from(innings).where(eq(innings.matchId, matchId));
  let currentInn = innRows.find((i) => i.inningsNumber === currentInningsNumber);
  if (!currentInn) {
    const newInnId = generateId();
    const now = nowIso();
    await env.DB.prepare(
      `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`
    )
      .bind(newInnId, matchId, currentInningsNumber, match.teamAShort, match.teamBShort, now)
      .run();
    currentInn = {
      id: newInnId,
      matchId,
      inningsNumber: currentInningsNumber,
      battingTeam: match.teamAShort,
      bowlingTeam: match.teamBShort,
      totalRuns: 0,
      wickets: 0,
      legalBalls: 0,
      extras: 0,
      status: 'active',
      startedAt: now,
      endedAt: null,
    };
  }

  // Phase 1: Atomic monotonic seq allocation inside MatchRoomDO
  const idempotencyKey = `sim-${matchId}-${generateId()}`;
  const alloc = await allocateMatchSeq(env, matchId, idempotencyKey, match.currentSeq);
  const nextSeq = alloc.seq;

  try {
    const battingRoster = rosters[currentInn.battingTeam] ?? DEFAULT_ROSTERS.IND;
    const bowlingRoster = rosters[currentInn.bowlingTeam] ?? DEFAULT_ROSTERS.AUS;
    const state: ActiveMatchState = activeState ?? {
      striker: battingRoster.batters[0],
      nonStriker: battingRoster.batters[1],
      nextBatterIndex: 2,
      bowler: bowlingRoster.bowlers[0],
      bowlerIndex: 0,
    };

    const outcome = weightedOutcome();
    const legal = isLegalDelivery(outcome.extraType);
    const totalRuns = outcome.runsOffBat + outcome.extraRuns;
    const slot = getNextDeliverySlot(currentInn.legalBalls, legal);
    const scoreAfter = currentInn.totalRuns + totalRuns;
    const wicketsAfter = outcome.isWicket ? Math.min(10, currentInn.wickets + 1) : currentInn.wickets;
    const extrasAfter = currentInn.extras + outcome.extraRuns;
    const shortCommentary = composeShortCommentary({
      batter: state.striker,
      bowler: state.bowler,
      runsOffBat: outcome.runsOffBat,
      extraRuns: outcome.extraRuns,
      extraType: outcome.extraType,
      isWicket: outcome.isWicket,
      wicketType: outcome.wicketType,
    });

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

    const maxLegalBalls = match.oversLimit * 6;
    let inningsEnded = wicketsAfter >= 10 || slot.legalBallsAfter >= maxLegalBalls;
    let matchEnded = false;
    let nextInningsNumber = currentInningsNumber;
    let nextTarget = targetRuns;
    let nextResultText = resultText;

    if (currentInn.inningsNumber === 2 && targetRuns && scoreAfter >= targetRuns) {
      inningsEnded = true;
      matchEnded = true;
      nextResultText = `${currentInn.battingTeam} won by ${10 - wicketsAfter} wicket(s).`;
    } else if (inningsEnded && currentInn.inningsNumber === 2) {
      matchEnded = true;
      if (targetRuns && scoreAfter === targetRuns - 1) {
        nextResultText = 'Match tied!';
      } else if (targetRuns) {
        nextResultText = `${currentInn.bowlingTeam} won by ${targetRuns - 1 - scoreAfter} run(s).`;
      }
    }

    let updatedActiveState: ActiveMatchState = {
      striker: nextStriker,
      nonStriker: nextNonStriker,
      nextBatterIndex,
      bowler: nextBowler,
      bowlerIndex: nextBowlerIndex,
    };

    const now = nowIso();
    const ballId = generateId();
    const batch: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO balls (
           id, match_id, innings_id, innings_number, seq, over_number, ball_in_over, is_legal,
           batter_name, non_striker_name, bowler_name, runs_off_bat, extra_runs, extra_type, total_runs,
           is_boundary, is_wicket, wicket_type, dismissed_batter, score_after, wickets_after,
           legal_balls_after, short_commentary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ballId,
        matchId,
        currentInn.id,
        currentInn.inningsNumber,
        nextSeq,
        slot.overNumber,
        slot.ballInOver,
        legal ? 1 : 0,
        state.striker,
        state.nonStriker,
        state.bowler,
        outcome.runsOffBat,
        outcome.extraRuns,
        outcome.extraType,
        totalRuns,
        outcome.isBoundary ? 1 : 0,
        outcome.isWicket ? 1 : 0,
        outcome.wicketType,
        outcome.isWicket ? state.striker : null,
        scoreAfter,
        wicketsAfter,
        slot.legalBallsAfter,
        shortCommentary,
        now
      ),
      env.DB.prepare(
        `UPDATE innings SET total_runs = ?, wickets = ?, legal_balls = ?, extras = ?${
          inningsEnded ? `, status = 'completed', ended_at = ?` : ''
        } WHERE id = ?`
      ).bind(
        ...(inningsEnded
          ? [scoreAfter, wicketsAfter, slot.legalBallsAfter, extrasAfter, now, currentInn.id]
          : [scoreAfter, wicketsAfter, slot.legalBallsAfter, extrasAfter, currentInn.id])
      ),
    ];

    if (inningsEnded && currentInn.inningsNumber === 1) {
      nextInningsNumber = 2;
      nextTarget = scoreAfter + 1;
      const secondBat = rosters[match.teamBShort] ?? DEFAULT_ROSTERS.AUS;
      const secondBowl = rosters[match.teamAShort] ?? DEFAULT_ROSTERS.IND;
      updatedActiveState = {
        striker: secondBat.batters[0],
        nonStriker: secondBat.batters[1],
        nextBatterIndex: 2,
        bowler: secondBowl.bowlers[0],
        bowlerIndex: 0,
      };
      batch.push(
        env.DB.prepare(
          `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
           VALUES (?, ?, 2, ?, ?, 'active', ?)
           ON CONFLICT(match_id, innings_number) DO NOTHING`
        ).bind(generateId(), matchId, match.teamBShort, match.teamAShort, now)
      );
    }

    batch.push(
      env.DB.prepare(
        `UPDATE matches SET current_seq = ?, current_innings = ?, target_runs = ?, status = ?,
         result_text = ?, metadata = ?, updated_at = ? WHERE id = ?`
      ).bind(
        nextSeq,
        nextInningsNumber,
        nextTarget,
        matchEnded ? 'completed' : 'live',
        nextResultText,
        JSON.stringify({ ...meta, rosters, activeState: updatedActiveState }),
        now,
        matchId
      )
    );

    if (outcome.isWicket) {
      batch.push(
        env.DB.prepare(
          `INSERT INTO match_events (id, match_id, type, severity, message, payload, created_at)
           VALUES (?, ?, 'wicket', 'info', ?, ?, ?)`
        ).bind(
          generateId(),
          matchId,
          `${outcome.wicketType || 'Wicket'}: ${state.striker} b ${state.bowler} (${scoreAfter}/${wicketsAfter})`,
          JSON.stringify({ seq: nextSeq, over: `${slot.overNumber - 1}.${slot.ballInOver}` }),
          now
        )
      );
    }

    // Phase 2a: Atomic D1 batch commit
    await env.DB.batch(batch);

    const serialized = serializeBallRow({
      id: ballId,
      matchId,
      inningsNumber: currentInn.inningsNumber,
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
      createdAt: now,
      aiCommentary: null,
    });

    // Phase 2b: Commit & broadcast inside MatchRoomDO
    await commitMatchBall(env, matchId, nextSeq, serialized, idempotencyKey);
    cacheDelPrefix('matches:');

    if (overCompleted) {
      const scorePromise = scoreCompletedOver(env, matchId, currentInn.inningsNumber, slot.overNumber).catch(() => {});
      if (options?.executionCtx) options.executionCtx.waitUntil(scorePromise);
      else await scorePromise;
    }

    await dispatchCommentaryJob(env, options?.executionCtx, {
      type: 'ai_commentary',
      ballId,
      matchId,
      seq: nextSeq,
      isDemo,
      matchTitle: match.title,
      battingTeam: currentInn.battingTeam,
      bowlingTeam: currentInn.bowlingTeam,
      inningsNumber: currentInn.inningsNumber,
      overNumber: slot.overNumber,
      ballInOver: slot.ballInOver,
      batterName: state.striker,
      bowlerName: state.bowler,
      runsOffBat: outcome.runsOffBat,
      extraRuns: outcome.extraRuns,
      extraType: outcome.extraType,
      totalRuns,
      isWicket: outcome.isWicket,
      wicketType: outcome.wicketType,
      scoreAfter,
      wicketsAfter,
      shortCommentary,
    });

    return { skipped: false as const, ball: serialized };
  } catch (err) {
    await rollbackMatchSeq(env, matchId, nextSeq, idempotencyKey);
    throw err;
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
 * Records a single admin-verified manual delivery using the exact same validation,
 * cricket engine rules, two-phase MatchRoomDO <-> D1 batch commit, prediction scoring,
 * and async AI commentary pipeline as the original Node backend.
 */
export async function recordManualDelivery(
  env: Env,
  matchId: string,
  input: ManualDeliveryInput,
  executionCtx?: { waitUntil: (promise: Promise<unknown>) => void }
) {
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
  if (
    (input.extraType === ExtraType.wide ||
      input.extraType === ExtraType.bye ||
      input.extraType === ExtraType.legbye) &&
    input.runsOffBat > 0
  ) {
    throw new HttpError(400, 'Bat runs must be 0 for wide, bye, or leg-bye deliveries.');
  }
  const wicketType = input.isWicket ? input.wicketType?.trim() || 'bowled' : null;
  if (input.isWicket && input.extraType === ExtraType.noball && wicketType !== 'run out') {
    throw new HttpError(400, 'Only run out dismissals are allowed on a no-ball.');
  }
  if (
    input.isWicket &&
    input.extraType === ExtraType.wide &&
    wicketType !== 'stumped' &&
    wicketType !== 'run out'
  ) {
    throw new HttpError(400, 'Only stumped or run out dismissals are allowed on a wide.');
  }

  const db = createDb(env.DB);
  const match = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
  if (!match) throw new HttpError(404, 'Match not found');
  if (match.status !== 'live') {
    throw new HttpError(409, `Cannot score delivery: match status is ${match.status} (must be live).`);
  }
  if (input.expectedSeq !== undefined && match.currentSeq !== input.expectedSeq) {
    throw new HttpError(
      409,
      `Match state advanced (expected seq #${input.expectedSeq}, current seq #${match.currentSeq}). Refresh and retry.`,
      'STALE_SEQUENCE'
    );
  }

  const idempotencyKey = `manual-${matchId}-${match.currentSeq}-${input.expectedSeq ?? 'any'}-${generateId()}`;
  const alloc = await allocateMatchSeq(env, matchId, idempotencyKey, match.currentSeq);
  const nextSeq = alloc.seq;

  try {
    // Re-read match right after acquiring DO sequence to catch stale expectedSeq under races
    const fresh = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
    if (!fresh) throw new HttpError(404, 'Match not found');
    if (input.expectedSeq !== undefined && fresh.currentSeq !== input.expectedSeq) {
      await rollbackMatchSeq(env, matchId, nextSeq, idempotencyKey);
      throw new HttpError(
        409,
        `Match state advanced (expected seq #${input.expectedSeq}, current seq #${fresh.currentSeq}). Refresh and retry.`,
        'STALE_SEQUENCE'
      );
    }

    const innRows = await db.select().from(innings).where(eq(innings.matchId, matchId));
    let currentInn = innRows.find((i) => i.inningsNumber === fresh.currentInnings);
    if (!currentInn) {
      const newInnId = generateId();
      const now = nowIso();
      await env.DB.prepare(
        `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
         VALUES (?, ?, 1, ?, ?, 'active', ?)`
      )
        .bind(newInnId, matchId, fresh.teamAShort, fresh.teamBShort, now)
        .run();
      currentInn = {
        id: newInnId,
        matchId,
        inningsNumber: 1,
        battingTeam: fresh.teamAShort,
        bowlingTeam: fresh.teamBShort,
        totalRuns: 0,
        wickets: 0,
        legalBalls: 0,
        extras: 0,
        status: 'active',
        startedAt: now,
        endedAt: null,
      };
    }

    const meta = parseMatchMeta(fresh.metadata);
    const rosters = meta.rosters ?? DEFAULT_ROSTERS;
    const isDemo = Boolean(fresh.isDemo || fresh.providerName === 'demo-simulator');

    const legal = isLegalDelivery(input.extraType);
    const totalRuns = input.runsOffBat + input.extraRuns;
    const slot = getNextDeliverySlot(currentInn.legalBalls, legal);
    const scoreAfter = currentInn.totalRuns + totalRuns;
    const wicketsAfter = input.isWicket ? Math.min(10, currentInn.wickets + 1) : currentInn.wickets;
    const extrasAfter = currentInn.extras + input.extraRuns;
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

    let nextStriker = striker;
    let nextNonStriker = nonStriker;
    if (input.runsOffBat % 2 === 1) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }
    const overCompleted = legal && slot.legalBallsAfter % 6 === 0;
    if (overCompleted) {
      [nextStriker, nextNonStriker] = [nextNonStriker, nextStriker];
    }

    const maxLegalBalls = fresh.oversLimit * 6;
    let inningsEnded = wicketsAfter >= 10 || slot.legalBallsAfter >= maxLegalBalls;
    let matchEnded = false;
    let nextInningsNumber = fresh.currentInnings;
    let nextTarget = fresh.targetRuns;
    let resultText = fresh.resultText;

    if (currentInn.inningsNumber === 2 && fresh.targetRuns && scoreAfter >= fresh.targetRuns) {
      inningsEnded = true;
      matchEnded = true;
      resultText = `${currentInn.battingTeam} won by ${10 - wicketsAfter} wicket(s).`;
    } else if (inningsEnded && currentInn.inningsNumber === 2) {
      matchEnded = true;
      if (fresh.targetRuns && scoreAfter === fresh.targetRuns - 1) {
        resultText = 'Match tied!';
      } else if (fresh.targetRuns) {
        resultText = `${currentInn.bowlingTeam} won by ${fresh.targetRuns - 1 - scoreAfter} run(s).`;
      }
    }

    const updatedActiveState: ActiveMatchState = {
      striker: nextStriker,
      nonStriker: nextNonStriker,
      nextBatterIndex: meta.activeState?.nextBatterIndex ?? 2,
      bowler,
      bowlerIndex: meta.activeState?.bowlerIndex ?? 0,
    };

    const now = nowIso();
    const ballId = generateId();
    const batch: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO balls (
           id, match_id, innings_id, innings_number, seq, over_number, ball_in_over, is_legal,
           batter_name, non_striker_name, bowler_name, runs_off_bat, extra_runs, extra_type, total_runs,
           is_boundary, is_wicket, wicket_type, dismissed_batter, score_after, wickets_after,
           legal_balls_after, short_commentary, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ballId,
        matchId,
        currentInn.id,
        currentInn.inningsNumber,
        nextSeq,
        slot.overNumber,
        slot.ballInOver,
        legal ? 1 : 0,
        striker,
        nonStriker,
        bowler,
        input.runsOffBat,
        input.extraRuns,
        input.extraType,
        totalRuns,
        isBoundary ? 1 : 0,
        input.isWicket ? 1 : 0,
        wicketType,
        input.isWicket ? striker : null,
        scoreAfter,
        wicketsAfter,
        slot.legalBallsAfter,
        shortCommentary,
        now
      ),
      env.DB.prepare(
        `UPDATE innings SET total_runs = ?, wickets = ?, legal_balls = ?, extras = ?${
          inningsEnded ? `, status = 'completed', ended_at = ?` : ''
        } WHERE id = ?`
      ).bind(
        ...(inningsEnded
          ? [scoreAfter, wicketsAfter, slot.legalBallsAfter, extrasAfter, now, currentInn.id]
          : [scoreAfter, wicketsAfter, slot.legalBallsAfter, extrasAfter, currentInn.id])
      ),
    ];

    if (inningsEnded && currentInn.inningsNumber === 1) {
      nextInningsNumber = 2;
      nextTarget = scoreAfter + 1;
      batch.push(
        env.DB.prepare(
          `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
           VALUES (?, ?, 2, ?, ?, 'active', ?)
           ON CONFLICT(match_id, innings_number) DO NOTHING`
        ).bind(generateId(), matchId, fresh.teamBShort, fresh.teamAShort, now)
      );
    }

    batch.push(
      env.DB.prepare(
        `UPDATE matches SET current_seq = ?, current_innings = ?, target_runs = ?, status = ?,
         result_text = ?, metadata = ?, updated_at = ? WHERE id = ?`
      ).bind(
        nextSeq,
        nextInningsNumber,
        nextTarget,
        matchEnded ? 'completed' : 'live',
        resultText,
        JSON.stringify({ ...meta, rosters, activeState: updatedActiveState }),
        now,
        matchId
      ),
      env.DB.prepare(
        `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
         VALUES (?, ?, 'admin_manual_delivery', 'info', ?, ?)`
      ).bind(
        generateId(),
        matchId,
        `Admin ${input.actorEmail ?? 'unknown'} scored seq #${nextSeq}: ${bowler} to ${striker} (${totalRuns}${input.isWicket ? ' W' : ''}).`,
        now
      )
    );

    await env.DB.batch(batch);

    const serialized = serializeBallRow({
      id: ballId,
      matchId,
      inningsNumber: currentInn.inningsNumber,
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
      createdAt: now,
      aiCommentary: null,
    });

    await commitMatchBall(env, matchId, nextSeq, serialized, idempotencyKey);
    cacheDelPrefix('matches:');

    if (matchEnded) {
      await broadcastMatchEvent(env, matchId, {
        type: 'match_status',
        matchId,
        data: { status: 'completed', resultText, updatedAt: now },
      });
    }

    if (overCompleted) {
      const scorePromise = scoreCompletedOver(env, matchId, currentInn.inningsNumber, slot.overNumber).catch(() => {});
      if (executionCtx) executionCtx.waitUntil(scorePromise);
      else await scorePromise;
    }

    await dispatchCommentaryJob(env, executionCtx, {
      type: 'ai_commentary',
      ballId,
      matchId,
      seq: nextSeq,
      isDemo,
      matchTitle: fresh.title,
      battingTeam: currentInn.battingTeam,
      bowlingTeam: currentInn.bowlingTeam,
      inningsNumber: currentInn.inningsNumber,
      overNumber: slot.overNumber,
      ballInOver: slot.ballInOver,
      batterName: striker,
      bowlerName: bowler,
      runsOffBat: input.runsOffBat,
      extraRuns: input.extraRuns,
      extraType: input.extraType,
      totalRuns,
      isWicket: input.isWicket,
      wicketType,
      scoreAfter,
      wicketsAfter,
      shortCommentary,
    });

    return { ball: serialized, matchEnded };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    await rollbackMatchSeq(env, matchId, nextSeq, idempotencyKey);
    throw err;
  }
}
