import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { resetRateLimitsForTest } from '../src/middleware/rateLimit.js';
import { scoreCompletedOver } from '../src/services/predictionService.js';

const app = createApp();
const runId = Date.now();
const fanEmail = `fan-test-${runId}@krikbuzz.live`;
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';

let fanToken = '';
let adminToken = '';

beforeAll(async () => {
  await prisma.$connect();
  resetRateLimitsForTest();
});

afterAll(async () => {
  // Clean up test user records so DB stays tidy
  await prisma.user.deleteMany({
    where: { email: { in: [fanEmail, `dup-${fanEmail}`] } },
  });
  await prisma.$disconnect();
});

describe('Mandatory API Contract & Security', () => {
  it('GET /api/health returns { status: "ok" }', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('POST /api/auth/signup creates a fan and ignores client-supplied admin role', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      name: 'Test Fan',
      email: fanEmail,
      password: 'Password!123',
      confirmPassword: 'Password!123',
      role: 'admin', // Must be ignored!
    });
    expect(res.status).toBe(201);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user.role).toBe('fan');
    fanToken = res.body.token;
  });

  it('rejects duplicate email signup with 409', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      name: 'Duplicate Fan',
      email: fanEmail,
      password: 'Password!123',
      confirmPassword: 'Password!123',
    });
    expect(res.status).toBe(409);
  });

  it('POST /api/auth/login authenticates fan and admin', async () => {
    const fanLogin = await request(app).post('/api/auth/login').send({
      email: fanEmail,
      password: 'Password!123',
    });
    expect(fanLogin.status).toBe(200);
    expect(typeof fanLogin.body.token).toBe('string');
    expect(fanLogin.body.user.role).toBe('fan');

    const adminLogin = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.user.role).toBe('admin');
    adminToken = adminLogin.body.token;
  });

  it('enforces RBAC on POST /api/matches/demo/simulate', async () => {
    const unauth = await request(app).post('/api/matches/demo/simulate');
    expect(unauth.status).toBe(401);

    const asFan = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`);
    expect(asFan.status).toBe(403);

    const asAdmin = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ count: 1 });
    expect(asAdmin.status).toBe(201);
    expect(asAdmin.body.simulated).toBe(1);
    expect(typeof asAdmin.body.ball.seq).toBe('number');
  });

  it('GET /api/matches and /api/matches/demo/balls?since=0 adhere to contract', async () => {
    const listRes = await request(app).get('/api/matches');
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.matches)).toBe(true);
    expect(listRes.body.matches.some((m: { id: string }) => m.id === 'demo')).toBe(true);

    const ballsRes = await request(app).get('/api/matches/demo/balls?since=0');
    expect(ballsRes.status).toBe(200);
    expect(Array.isArray(ballsRes.body.balls)).toBe(true);
    expect(ballsRes.body.balls.length).toBeGreaterThan(0);

    // Ensure ascending sequence order
    const seqs = ballsRes.body.balls.map((b: { seq: number }) => b.seq);
    for (let i = 1; i < seqs.length; i += 1) {
      expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
    }
  });

  it('handles predictions, duplicate rejection, server-side locking, and leaderboard', async () => {
    const statusRes = await request(app).get('/api/matches/demo/predictions/status');
    expect(statusRes.status).toBe(200);
    const { currentInnings, nextPredictableOver, currentOver } = statusRes.body.overStatus;

    // Locked over (already started) must fail with 409
    if (currentOver >= 1) {
      const locked = await request(app)
        .post('/api/matches/demo/predictions')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ innings: currentInnings, over: currentOver, bucket: '6-10' });
      expect(locked.status).toBe(409);
    }

    // Valid upcoming over succeeds
    const valid = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: currentInnings, over: nextPredictableOver, bucket: '6-10' });
    expect(valid.status).toBe(201);

    // Duplicate prediction for same user/innings/over rejected
    const dup = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: currentInnings, over: nextPredictableOver, bucket: '11+' });
    expect(dup.status).toBe(409);

    // Leaderboard endpoint works
    const lb = await request(app).get('/api/matches/demo/leaderboard');
    expect(lb.status).toBe(200);
    expect(Array.isArray(lb.body.leaderboard)).toBe(true);
    expect(lb.body.leaderboard.length).toBeGreaterThan(0);

    // Ensure scoreCompletedOver handles scoring safely
    const scored = await scoreCompletedOver('demo', currentInnings, 999);
    expect(scored).toBe(0);
  });

  it('blocks abusive chat messages with HTTP 422 and enforces 5 msgs / 10s rate limit', async () => {
    resetRateLimitsForTest();

    // First message: abusive -> blocked 422
    const blocked = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ content: 'You are a total bastard' });
    expect(blocked.status).toBe(422);
    expect(blocked.body.blocked).toBe(true);

    // Consume remaining 4 slots inside the 10s window
    for (let i = 0; i < 4; i += 1) {
      const ok = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fanToken}`)
        .send({ content: `Great bowling spell #${i + 1}!` });
      expect(ok.status).toBe(201);
    }

    // 6th request within 10s must hit 429 Too Many Requests
    const rateLimited = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ content: 'One message too fast' });
    expect(rateLimited.status).toBe(429);
  });

  it('Ask the Match returns grounded answer and refuses unsupported predictions', async () => {
    const factual = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who is the top scorer?' });
    expect(factual.status).toBe(200);
    expect(typeof factual.body.answer).toBe('string');
    expect(factual.body.grounded).toBe(true);

    const refusal = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'Who will win next year World Cup and what are the betting odds?' });
    expect(refusal.status).toBe(200);
    expect(refusal.body.answer.toLowerCase()).toMatch(/stored|cannot|only answer/);
  });

  it('returns HTTP 400 for malformed JSON, HTTP 413 for oversized payloads, and HTTP 404 for unknown routes without leaking stacks', async () => {
    const badJson = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe('Malformed JSON request body');
    expect(JSON.stringify(badJson.body)).not.toMatch(/at |node_modules|\.ts/i);

    const huge = JSON.stringify({ content: 'x'.repeat(1_200_000) });
    const tooLarge = await request(app)
      .post('/api/matches/demo/chat')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${fanToken}`)
      .send(huge);
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error).toBe('Request payload too large');
    expect(JSON.stringify(tooLarge.body)).not.toMatch(/at |node_modules|\.ts/i);

    const notFound = await request(app).get('/api/does-not-exist-route');
    expect(notFound.status).toBe(404);
  });
});
