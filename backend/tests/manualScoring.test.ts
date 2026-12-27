import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { InningsStatus, MatchStatus } from '@prisma/client';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { resetRateLimitsForTest } from '../src/middleware/rateLimit.js';

const app = createApp();
const runId = Date.now();
const MATCH_ID = `manual-score-${runId}`;
const fanEmail = `manual-fan-${runId}@krikbuzz.live`;
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';

let fanToken = '';
let adminToken = '';

beforeAll(async () => {
  await prisma.$connect();
  resetRateLimitsForTest();

  await prisma.match.create({
    data: {
      id: MATCH_ID,
      title: 'Manual Score Test Match',
      seriesName: 'Stage 5 Test',
      category: 'test',
      venue: 'Test Ground',
      format: 'T20',
      oversLimit: 20,
      isDemo: false,
      status: MatchStatus.live,
      teamAName: 'Team A',
      teamAShort: 'TMA',
      teamAFlag: '',
      teamBName: 'Team B',
      teamBShort: 'TMB',
      teamBFlag: '',
      tossWinner: 'TMA',
      tossDecision: 'bat',
      currentSeq: 0,
      currentInnings: 1,
    },
  });
  await prisma.innings.create({
    data: { matchId: MATCH_ID, inningsNumber: 1, battingTeam: 'TMA', bowlingTeam: 'TMB', status: InningsStatus.active },
  });

  const fanRes = await request(app).post('/api/auth/signup').send({
    name: 'Manual Fan',
    email: fanEmail,
    password: 'FanPassword!123',
    confirmPassword: 'FanPassword!123',
  });
  fanToken = fanRes.body.token;

  const adminRes = await request(app).post('/api/auth/login').send({
    email: adminEmail,
    password: adminPassword,
  });
  adminToken = adminRes.body.token;
});

afterAll(async () => {
  await prisma.match.deleteMany({ where: { id: MATCH_ID } });
  await prisma.user.deleteMany({ where: { email: fanEmail } });
  await prisma.$disconnect();
});

describe('Admin Manual Ball-by-Ball Scoring', () => {
  it('enforces admin RBAC and rejects invalid delivery combinations', async () => {
    const base = { striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 0, extraType: 'none', extraRuns: 0, isWicket: false };

    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).send(base)).status).toBe(401);
    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${fanToken}`).send(base)).status).toBe(403);

    // Same striker & non-striker
    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${adminToken}`).send({ ...base, nonStriker: 'S1' })).status).toBe(400);
    // Wide with bat runs
    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${adminToken}`).send({ ...base, extraType: 'wide', extraRuns: 1, runsOffBat: 2 })).status).toBe(400);
    // Caught on no-ball
    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${adminToken}`).send({ ...base, extraType: 'noball', extraRuns: 1, isWicket: true, wicketType: 'caught' })).status).toBe(400);
    // Extra runs with extraType none
    expect((await request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${adminToken}`).send({ ...base, extraType: 'none', extraRuns: 1 })).status).toBe(400);
  });

  it('records valid deliveries, guards stale expectedSeq with 409, and reconciles scorecard', async () => {
    const post = (body: Record<string, unknown>) =>
      request(app).post(`/api/admin/matches/${MATCH_ID}/deliveries`).set('Authorization', `Bearer ${adminToken}`).send(body);

    const d1 = await post({ striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 4, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: 0 });
    expect(d1.status).toBe(201);
    expect(d1.body.ball.seq).toBe(1);
    expect(d1.body.ball.scoreAfter).toBe(4);

    // Stale expectedSeq rejected (prevents duplicate rapid submissions)
    const stale = await post({ striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 1, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: 0 });
    expect(stale.status).toBe(409);

    // Wide (illegal, +1 team run, +0 legal ball)
    const d2 = await post({ striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 0, extraType: 'wide', extraRuns: 1, isWicket: false, expectedSeq: 1 });
    expect(d2.status).toBe(201);
    expect(d2.body.ball.legalBallsAfter).toBe(1);

    // No-ball + 2 bat runs (illegal, +3 team runs)
    const d3 = await post({ striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 2, extraType: 'noball', extraRuns: 1, isWicket: false, expectedSeq: 2 });
    expect(d3.status).toBe(201);
    expect(d3.body.ball.scoreAfter).toBe(8);
    expect(d3.body.ball.legalBallsAfter).toBe(1);

    // Wicket (legal)
    const d4 = await post({ striker: 'S1', nonStriker: 'S2', bowler: 'B1', runsOffBat: 0, extraType: 'none', extraRuns: 0, isWicket: true, wicketType: 'bowled', expectedSeq: 3 });
    expect(d4.status).toBe(201);
    expect(d4.body.ball.wicketsAfter).toBe(1);
    expect(d4.body.ball.legalBallsAfter).toBe(2);

    const detail = await request(app).get(`/api/matches/${MATCH_ID}`);
    expect(detail.status).toBe(200);
    const sc = detail.body.match.scorecards[0];
    expect(sc.totalRuns).toBe(8);
    expect(sc.wickets).toBe(1);
    expect(sc.legalBalls).toBe(2);
    expect(sc.overs).toBe('0.2');
    expect(sc.extras).toEqual({ total: 2, wides: 1, noBalls: 1, byes: 0, legByes: 0 });
  });
});
