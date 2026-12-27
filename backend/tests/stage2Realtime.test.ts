import http from 'http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { ExtraType, InningsStatus, MatchStatus, PredictionBucket, Prisma } from '@prisma/client';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { eventBus } from '../src/lib/pubsub.js';
import { wsHub } from '../src/services/wsHub.js';
import { simulateNextBall } from '../src/services/simulatorCore.js';
import { scoreCompletedOver } from '../src/services/predictionService.js';
import { resetRateLimitsForTest } from '../src/middleware/rateLimit.js';
import { env } from '../src/config/env.js';
import { moderateChatMessage } from '../src/services/aiService.js';

const app = createApp();
let server: http.Server;
let port = 0;

const runId = Date.now();
const CONC_MATCH_ID = `stage2-conc-${runId}`;
const SHORT_MATCH_ID = `stage2-1ov-${runId}`;
const fanAEmail = `stage2-fana-${runId}@krikbuzz.live`;
const fanBEmail = `stage2-fanb-${runId}@krikbuzz.live`;

let fanAToken = '';
let fanBToken = '';

beforeAll(async () => {
  await prisma.$connect();
  await eventBus.initSubscriber();
  resetRateLimitsForTest();

  server = http.createServer(app);
  wsHub.attach(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });

  // Create two isolated non-demo test matches (never touches `demo`!)
  for (const [id, oversLimit] of [[CONC_MATCH_ID, 20], [SHORT_MATCH_ID, 1]] as const) {
    await prisma.match.create({
      data: {
        id,
        title: `Stage 2 Test Match (${id})`,
        seriesName: 'Stage 2 Verification',
        category: 'test',
        venue: 'Test Oval',
        format: 'T20',
        oversLimit,
        isDemo: false,
        status: MatchStatus.live,
        teamAName: 'Team Alpha',
        teamAShort: 'ALP',
        teamAFlag: '',
        teamBName: 'Team Beta',
        teamBShort: 'BET',
        teamBFlag: '',
        tossWinner: 'ALP',
        tossDecision: 'bat',
        currentSeq: 0,
        currentInnings: 1,
        metadata: {
          rosters: {
            ALP: { name: 'Team Alpha', short: 'ALP', flag: '', batters: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11'], bowlers: ['AB1', 'AB2'] },
            BET: { name: 'Team Beta', short: 'BET', flag: '', batters: ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11'], bowlers: ['BB1', 'BB2'] },
          },
          activeState: { striker: 'A1', nonStriker: 'A2', nextBatterIndex: 2, bowler: 'BB1', bowlerIndex: 0 },
        },
      },
    });
    await prisma.innings.create({
      data: {
        matchId: id,
        inningsNumber: 1,
        battingTeam: 'ALP',
        bowlingTeam: 'BET',
        status: InningsStatus.active,
      },
    });
  }

  const resA = await request(app).post('/api/auth/signup').send({
    name: 'Stage2 Fan A',
    email: fanAEmail,
    password: 'Stage2Password!1',
    confirmPassword: 'Stage2Password!1',
  });
  fanAToken = resA.body.token;

  const resB = await request(app).post('/api/auth/signup').send({
    name: 'Stage2 Fan B',
    email: fanBEmail,
    password: 'Stage2Password!1',
    confirmPassword: 'Stage2Password!1',
  });
  fanBToken = resB.body.token;
});

afterAll(async () => {
  await wsHub.close();
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await prisma.match.deleteMany({ where: { id: { in: [CONC_MATCH_ID, SHORT_MATCH_ID] } } });
  await prisma.user.deleteMany({ where: { email: { in: [fanAEmail, fanBEmail] } } });
  await eventBus.close();
  await prisma.$disconnect();
});

describe('Stage 2 — Concurrency, Innings Transitions, Replay Ordering, Predictions & Chat Isolation', () => {
  it('maintains unique gap-free sequences under 10 concurrent deliveries and rejects duplicate seq inserts', async () => {
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => simulateNextBall(CONC_MATCH_ID))
    );
    const seqs = outcomes
      .filter((o): o is Extract<typeof o, { skipped: false }> => !o.skipped)
      .map((o) => o.ball.seq)
      .sort((a, b) => a - b);

    expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const storedBalls = await prisma.ball.findMany({ where: { matchId: CONC_MATCH_ID }, orderBy: { seq: 'asc' } });
    expect(storedBalls).toHaveLength(10);

    const inn = await prisma.innings.findUniqueOrThrow({
      where: { matchId_inningsNumber: { matchId: CONC_MATCH_ID, inningsNumber: 1 } },
    });
    const sumRuns = storedBalls.reduce((s, b) => s + b.totalRuns, 0);
    const sumLegal = storedBalls.filter((b) => b.isLegal).length;
    expect(inn.totalRuns).toBe(sumRuns);
    expect(inn.legalBalls).toBe(sumLegal);

    // Duplicate (matchId, seq) MUST be rejected by PostgreSQL unique constraint (P2002)
    await expect(
      prisma.ball.create({
        data: {
          matchId: CONC_MATCH_ID,
          inningsId: inn.id,
          inningsNumber: 1,
          seq: 1,
          overNumber: 1,
          ballInOver: 1,
          isLegal: true,
          batterName: 'Dup',
          nonStrikerName: 'Dup2',
          bowlerName: 'B',
          runsOffBat: 0,
          extraRuns: 0,
          extraType: ExtraType.none,
          totalRuns: 0,
          isBoundary: false,
          isWicket: false,
          scoreAfter: 0,
          wicketsAfter: 0,
          legalBallsAfter: 1,
          shortCommentary: 'duplicate',
        },
      })
    ).rejects.toThrow(Prisma.PrismaClientKnownRequestError);
  });

  it('replays missed balls strictly BEFORE live events on reconnect', async () => {
    const startSeq = 5;
    const received: number[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${CONC_MATCH_ID}&since=${startSeq}`);

    ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as { type: string; seq?: number };
      if (m.type === 'ball' && typeof m.seq === 'number') {
        received.push(m.seq);
      }
    });

    await new Promise<void>((res) => ws.once('open', () => res()));
    // Trigger 2 live deliveries immediately after opening while replay may be in flight
    await simulateNextBall(CONC_MATCH_ID);
    await simulateNextBall(CONC_MATCH_ID);
    await new Promise((r) => setTimeout(r, 400));

    // Must contain 6..12 strictly in ascending order with zero duplicates
    expect(received).toEqual([6, 7, 8, 9, 10, 11, 12]);
    ws.close();
  });

  it('handles concurrent predictions, over transition scoring, leaderboard order, and completed-match lock', async () => {
    // Predict Innings 1, Over 1 BEFORE any ball is bowled on SHORT_MATCH_ID
    const burst = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/matches/${SHORT_MATCH_ID}/predictions`)
          .set('Authorization', `Bearer ${fanAToken}`)
          .send({ innings: 1, over: 1, bucket: '6-10' })
      )
    );
    const statuses = burst.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409, 409, 409]);

    // Invalid bucket rejected
    const badBucket = await request(app)
      .post(`/api/matches/${SHORT_MATCH_ID}/predictions`)
      .set('Authorization', `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 1, bucket: '99-100' });
    expect(badBucket.status).toBe(400);

    // Fan B predicts 0-5 before over starts
    const predB = await request(app)
      .post(`/api/matches/${SHORT_MATCH_ID}/predictions`)
      .set('Authorization', `Bearer ${fanBToken}`)
      .send({ innings: 1, over: 1, bucket: '0-5', pointsAwarded: 999 });
    expect(predB.status).toBe(201);

    // Drive 1-over match through Innings 1 & Innings 2 until completion
    for (let i = 0; i < 40; i += 1) {
      const m = await prisma.match.findUniqueOrThrow({ where: { id: SHORT_MATCH_ID } });
      if (m.status === MatchStatus.completed) break;
      await simulateNextBall(SHORT_MATCH_ID);
    }

    const finished = await prisma.match.findUniqueOrThrow({
      where: { id: SHORT_MATCH_ID },
      include: { innings: { orderBy: { inningsNumber: 'asc' } } },
    });
    expect(finished.status).toBe(MatchStatus.completed);
    expect(finished.innings).toHaveLength(2);
    expect(finished.innings[0].status).toBe(InningsStatus.completed);
    expect(finished.targetRuns).toBe(finished.innings[0].totalRuns + 1);
    expect(finished.resultText).toBeTruthy();

    // Ensure Innings 1 Over 1 predictions are scored strictly from persisted balls
    await scoreCompletedOver(SHORT_MATCH_ID, 1, 1);
    const over1Balls = await prisma.ball.findMany({ where: { matchId: SHORT_MATCH_ID, inningsNumber: 1, overNumber: 1 } });
    const actualRuns = over1Balls.reduce((s, b) => s + b.totalRuns, 0);

    const lbRes = await request(app).get(`/api/matches/${SHORT_MATCH_ID}/leaderboard`);
    expect(lbRes.status).toBe(200);
    expect(lbRes.body.leaderboard).toHaveLength(2);
    // Leaderboard sorted descending by points
    expect(lbRes.body.leaderboard[0].points).toBeGreaterThanOrEqual(lbRes.body.leaderboard[1].points);

    const predRows = await prisma.prediction.findMany({ where: { matchId: SHORT_MATCH_ID }, include: { result: true } });
    for (const p of predRows) {
      expect(p.result?.actualRuns).toBe(actualRuns);
      expect([0, 3, 10]).toContain(p.result?.pointsAwarded);
    }

    // Completed match rejects new predictions with 409 PREDICTION_LOCKED
    const afterDone = await request(app)
      .post(`/api/matches/${SHORT_MATCH_ID}/predictions`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ innings: 2, over: 1, bucket: '6-10' });
    expect(afterDone.status).toBe(409);
  });

  it('validates chat payloads, blocks abuse without broadcasting, and isolates chat rooms', async () => {
    resetRateLimitsForTest();

    const roomConcMsgs: Array<{ type: string; data?: { content?: string } }> = [];
    const roomShortMsgs: Array<{ type: string; data?: { content?: string } }> = [];

    const wsConc = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${CONC_MATCH_ID}&since=999999`);
    const wsShort = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${SHORT_MATCH_ID}&since=999999`);
    await Promise.all([
      new Promise<void>((res) => wsConc.once('open', () => res())),
      new Promise<void>((res) => wsShort.once('open', () => res())),
    ]);
    wsConc.on('message', (d) => roomConcMsgs.push(JSON.parse(d.toString())));
    wsShort.on('message', (d) => roomShortMsgs.push(JSON.parse(d.toString())));

    // Empty / too long / malformed content rejected with 400
    expect(
      (await request(app).post(`/api/matches/${CONC_MATCH_ID}/chat`).set('Authorization', `Bearer ${fanAToken}`).send({ content: '   ' })).status
    ).toBe(400);
    expect(
      (await request(app).post(`/api/matches/${CONC_MATCH_ID}/chat`).set('Authorization', `Bearer ${fanAToken}`).send({ content: 'a'.repeat(401) })).status
    ).toBe(400);
    expect(
      (await request(app).post(`/api/matches/${CONC_MATCH_ID}/chat`).set('Authorization', `Bearer ${fanAToken}`).send({ content: 12345 })).status
    ).toBe(400);

    // Controlled abusive test phrase blocked with 422 and NEVER broadcast
    const blocked = await request(app)
      .post(`/api/matches/${CONC_MATCH_ID}/chat`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ content: 'You are an asshole' });
    expect(blocked.status).toBe(422);

    // Allowed message broadcast ONLY to CONC_MATCH_ID
    const allowed = await request(app)
      .post(`/api/matches/${CONC_MATCH_ID}/chat`)
      .set('Authorization', `Bearer ${fanAToken}`)
      .send({ content: 'Clean boundary on the isolated room!' });
    expect(allowed.status).toBe(201);

    await new Promise((r) => setTimeout(r, 250));
    const concChats = roomConcMsgs.filter((m) => m.type === 'chat');
    const shortChats = roomShortMsgs.filter((m) => m.type === 'chat');
    expect(concChats).toHaveLength(1);
    expect(concChats[0].data?.content).toBe('Clean boundary on the isolated room!');
    expect(shortChats).toHaveLength(0);

    wsConc.close();
    wsShort.close();
  });

  it('falls back to Layer 1 local policy when Gemini moderation is unavailable without blocking legitimate chat', async () => {
    const prevKey = env.GEMINI_API_KEY;
    env.GEMINI_API_KEY = 'fake-test-key-for-failure-path';
    const { setGeminiClientForTest } = await import('../src/services/aiService.js');
    const { clearRedisAiBudgetForTest } = await import('../src/lib/aiBudget.js');
    await clearRedisAiBudgetForTest();
    setGeminiClientForTest({
      models: { generateContent: vi.fn().mockRejectedValue(new Error('Provider unreachable')) },
    });

    try {
      const legit = await moderateChatMessage('Completely polite cricket reaction');
      expect(legit.allowed).toBe(true);
      expect(legit.provider).toBe('safety-filter-fallback');
      expect(legit.degraded).toBe(true);

      const abusive = await moderateChatMessage('You are an asshole');
      expect(abusive.allowed).toBe(false);
      expect(abusive.provider).toBe('safety-filter');

      const xss = await moderateChatMessage('<script>alert(1)</script> nice shot');
      expect(xss.allowed).toBe(false);
      expect(xss.provider).toBe('safety-filter');
    } finally {
      setGeminiClientForTest(null);
      await clearRedisAiBudgetForTest();
      env.GEMINI_API_KEY = prevKey;
    }
  });
});
