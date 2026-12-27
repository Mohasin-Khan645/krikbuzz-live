import http from 'http';
import crypto from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { eventBus } from '../src/lib/pubsub.js';
import { wsHub } from '../src/services/wsHub.js';
import { resetRateLimitsForTest } from '../src/middleware/rateLimit.js';

const app = createApp();
let server: http.Server;
let port = 0;

const runId = Date.now();
const fanEmail = `sec-vitest-${runId}@krikbuzz.live`;
const fanPassword = `SecVitest!${runId}`;
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';

let fanToken = '';
let fanId = '';
let adminToken = '';
let adminId = '';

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
});

afterAll(async () => {
  await wsHub.close();
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await prisma.chatMessage.deleteMany({ where: { user: { email: fanEmail } } });
  await prisma.prediction.deleteMany({ where: { user: { email: fanEmail } } });
  await prisma.user.deleteMany({ where: { email: fanEmail } });
  await eventBus.close();
  await prisma.$disconnect();
});

function wsConnect(
  url: string,
  sendPayload?: unknown
): Promise<{
  opened: boolean;
  handshakeError: string | null;
  msgs: Array<Record<string, unknown>>;
  closed: { code: number; reason: string } | null;
}> {
  return new Promise((resolve) => {
    const msgs: Array<Record<string, unknown>> = [];
    let opened = false;
    let handshakeError: string | null = null;
    let closed: { code: number; reason: string } | null = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ opened, handshakeError, msgs, closed });
    };
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      finish();
    }, 600);

    ws.on('open', () => {
      opened = true;
      if (sendPayload !== undefined) {
        ws.send(typeof sendPayload === 'string' ? sendPayload : JSON.stringify(sendPayload));
      }
    });
    ws.on('message', (data) => {
      try {
        msgs.push(JSON.parse(data.toString()) as Record<string, unknown>);
      } catch {
        // ignore
      }
    });
    ws.on('unexpected-response', (_req, res) => {
      handshakeError = `HTTP ${res.statusCode ?? 0}`;
      ws.terminate();
      finish();
    });
    ws.on('close', (code, reason) => {
      closed = { code, reason: reason.toString() };
      finish();
    });
    ws.on('error', (err) => {
      if (!opened && !handshakeError) {
        handshakeError = err.message;
      }
    });
  });
}

describe('Stage 1 — Authentication, JWT, RBAC, API & WebSocket Security', () => {
  it('validates signup inputs, ignores client role, stores bcrypt hash, and never returns passwordHash', async () => {
    const weak = await request(app).post('/api/auth/signup').send({
      name: 'Weak User',
      email: `weak-${fanEmail}`,
      password: '123',
      confirmPassword: '123',
    });
    expect(weak.status).toBe(400);

    const invalidEmail = await request(app).post('/api/auth/signup').send({
      name: 'Bad Email',
      email: 'not-an-email',
      password: fanPassword,
      confirmPassword: fanPassword,
    });
    expect(invalidEmail.status).toBe(400);

    const mismatch = await request(app).post('/api/auth/signup').send({
      name: 'Mismatch',
      email: `mis-${fanEmail}`,
      password: fanPassword,
      confirmPassword: 'OtherPassword!123',
    });
    expect(mismatch.status).toBe(400);

    const ok = await request(app).post('/api/auth/signup').send({
      name: 'Security Fan',
      email: fanEmail,
      password: fanPassword,
      confirmPassword: fanPassword,
      role: 'admin',
    });
    expect(ok.status).toBe(201);
    expect(ok.body.user.role).toBe('fan');
    expect(ok.body.user).not.toHaveProperty('passwordHash');
    expect(ok.body.user).not.toHaveProperty('password');
    fanToken = ok.body.token;
    fanId = ok.body.user.id;

    const dbUser = await prisma.user.findUnique({ where: { id: fanId } });
    expect(dbUser).not.toBeNull();
    expect(dbUser!.passwordHash).not.toBe(fanPassword);
    expect(dbUser!.passwordHash.startsWith('$2')).toBe(true);

    const dup = await request(app).post('/api/auth/signup').send({
      name: 'Duplicate',
      email: fanEmail,
      password: fanPassword,
      confirmPassword: fanPassword,
    });
    expect(dup.status).toBe(409);
  });

  it('returns uniform 401 errors for wrong password and unknown account and logs in fan & admin', async () => {
    const wrong = await request(app).post('/api/auth/login').send({
      email: fanEmail,
      password: 'WrongPassword!123',
    });
    const unknown = await request(app).post('/api/auth/login').send({
      email: `unknown-${runId}@krikbuzz.live`,
      password: 'WrongPassword!123',
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error).toBe(unknown.body.error);

    const adminRes = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.user.role).toBe('admin');
    expect(adminRes.body.user).not.toHaveProperty('passwordHash');
    adminToken = adminRes.body.token;
    adminId = adminRes.body.user.id;
  });

  it('rejects missing, malformed, tampered, expired, alg:none, HS512, and empty-sub JWTs', async () => {
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer not.a.jwt')).status).toBe(401);

    const forged = jwt.sign({ sub: fanId, email: fanEmail, role: 'admin' }, 'wrong-secret-0123456789', { expiresIn: '1h' });
    expect((await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${forged}`)).status).toBe(401);

    const parts = fanToken.split('.');
    const escalated = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(parts[1], 'base64url').toString()), role: 'admin' })
    ).toString('base64url');
    expect(
      (await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${parts[0]}.${escalated}.${parts[2]}`)).status
    ).toBe(401);

    const expired = jwt.sign({ sub: fanId, email: fanEmail, role: 'fan' }, env.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: -30,
    });
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expired}`)).status).toBe(401);

    // Logout immediately revokes token jti durably in PostgreSQL (+ Redis fast path)
    const loginAgain = await request(app).post('/api/auth/login').send({ email: fanEmail, password: fanPassword });
    expect(loginAgain.status).toBe(200);
    const revokeTok = loginAgain.body.token as string;
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${revokeTok}`)).status).toBe(200);
    const outRes = await request(app).post('/api/auth/logout').set('Authorization', `Bearer ${revokeTok}`);
    expect(outRes.status).toBe(200);
    expect(outRes.body.loggedOut).toBe(true);
    expect(['postgres+redis', 'postgres', 'redis']).toContain(outRes.body.revocation);
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${revokeTok}`)).status).toBe(401);

    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const nonePayload = Buffer.from(JSON.stringify({ sub: adminId, email: adminEmail, role: 'admin' })).toString('base64url');
    expect(
      (await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${noneHeader}.${nonePayload}.`)).status
    ).toBe(401);

    const hs512 = jwt.sign({ sub: adminId, email: adminEmail, role: 'admin' }, env.JWT_SECRET, {
      algorithm: 'HS512',
      expiresIn: '1h',
    });
    expect((await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${hs512}`)).status).toBe(401);

    const emptySub = jwt.sign({ sub: '', email: adminEmail, role: 'admin' }, env.JWT_SECRET, {
      algorithm: 'HS256',
      expiresIn: '1h',
    });
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${emptySub}`)).status).toBe(401);
  });

  it('enforces RBAC strictly across admin and fan endpoints', async () => {
    // Public read endpoints
    expect((await request(app).get('/api/matches')).status).toBe(200);
    expect((await request(app).get('/api/matches/demo')).status).toBe(200);

    // Admin overview
    expect((await request(app).get('/api/admin/overview')).status).toBe(401);
    expect((await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
    expect((await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${adminToken}`)).status).toBe(200);

    // Internal provider sync logs are admin-only
    expect((await request(app).get('/api/providers/status')).status).toBe(401);
    expect((await request(app).get('/api/providers/status').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
    expect((await request(app).get('/api/providers/status').set('Authorization', `Bearer ${adminToken}`)).status).toBe(200);

    // Manual simulation is admin-only
    expect((await request(app).post('/api/matches/demo/simulate')).status).toBe(401);
    expect((await request(app).post('/api/matches/demo/simulate').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
    const simOk = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ count: 1 });
    expect(simOk.status).toBe(201);
  });

  it('handles SQLi, spoofed user identity, CORS, headers, malformed JSON, and oversized payloads safely', async () => {
    expect((await request(app).get(`/api/matches/${encodeURIComponent("' OR '1'='1")}`)).status).toBe(404);
    expect((await request(app).get(`/api/matches?q=${encodeURIComponent("'; DROP TABLE users; --")}`)).status).toBe(200);
    expect((await request(app).get('/api/matches/demo/balls?since=-5')).status).toBe(400);

    // XSS/script payloads are blocked by Layer 1 deterministic moderation (HTTP 422)
    const xssRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ content: 'Great boundary! <script>alert(1)</script>', userId: adminId, userName: 'SPOOFED ADMIN' });
    expect(xssRes.status).toBe(422);

    // Legitimate message succeeds and NEVER trusts client-supplied userId/userName
    const chatRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ content: 'Great boundary down the ground!', userId: adminId, userName: 'SPOOFED ADMIN' });
    expect(chatRes.status).toBe(201);
    expect(chatRes.body.message.userId).toBe(fanId);
    expect(chatRes.body.message.userName).toBe('Security Fan');

    const badCors = await request(app).get('/api/health').set('Origin', 'https://evil.example.com');
    expect(badCors.headers['access-control-allow-origin']).toBeUndefined();
    expect(badCors.headers['x-powered-by']).toBeUndefined();
    expect(badCors.headers['x-content-type-options']).toBe('nosniff');

    const badJson = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{broken');
    expect(badJson.status).toBe(400);
    expect(badJson.text).not.toMatch(/node_modules|\.ts\b|stack/i);

    const huge = await request(app)
      .post('/api/matches/demo/chat')
      .set('Content-Type', 'application/json')
      .set('Authorization', `Bearer ${fanToken}`)
      .send(JSON.stringify({ content: 'x'.repeat(1_200_000) }));
    expect(huge.status).toBe(413);
    expect(huge.text).not.toMatch(/node_modules|\.ts\b|stack/i);
  });

  it('rejects invalid/non-existent matchIds, bad since, unauthorized commands, and malformed JSON on WebSocket', async () => {
    const badFormat = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=${encodeURIComponent('../etc/passwd')}&since=0`);
    expect(badFormat.opened).toBe(false);
    expect(badFormat.handshakeError).toBe('HTTP 400');

    const nonExistent = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=nonexistent-match-${crypto.randomUUID()}&since=0`);
    expect(nonExistent.opened).toBe(false);
    expect(nonExistent.handshakeError).toBe('HTTP 404');
    expect(nonExistent.msgs.some((m) => m.type === 'connected')).toBe(false);

    const badSince = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=demo&since=-1`);
    expect(badSince.closed?.code).toBe(1008);

    const adminCmd = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=demo&since=999999`, {
      type: 'simulate',
      matchId: 'demo',
      role: 'admin',
    });
    expect(adminCmd.msgs.some((m) => m.type === 'error')).toBe(true);

    const badJson = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=demo&since=999999`, '{not-json');
    expect(badJson.msgs.some((m) => m.type === 'error')).toBe(true);

    const valid = await wsConnect(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
    const balls = valid.msgs.filter((m) => m.type === 'ball').map((m) => Number(m.seq));
    expect(balls.length).toBeGreaterThan(0);
    for (let i = 1; i < balls.length; i += 1) {
      expect(balls[i]).toBeGreaterThan(balls[i - 1]);
    }
  });
});
