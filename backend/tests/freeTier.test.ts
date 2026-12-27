import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { env } from '../src/config/env.js';
import { getRedisClient } from '../src/lib/cache.js';
import { getSyncSchedulerStatus, startProviderSyncScheduler } from '../src/services/syncScheduler.js';
import { resetProviderCacheForTest } from '../src/providers/index.js';

const app = createApp();
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';

beforeAll(async () => {
  await prisma.$connect();
});

afterAll(async () => {
  await prisma.revokedToken.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() + 8 * 86_400_000) } } }).catch(() => {});
  await prisma.$disconnect();
});

describe('Free-Tier Safeguards — Durable JWT Revocation & Scheduler Singleton', () => {
  it('revokes admin JWT durably in PostgreSQL so logout survives Redis key loss / restart', async () => {
    const loginRes = await request(app).post('/api/auth/login').send({
      email: adminEmail,
      password: adminPassword,
    });
    expect(loginRes.status).toBe(200);
    const token = loginRes.body.token as string;
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
      jti: string;
    };
    expect(typeof payload.jti).toBe('string');

    // Valid before logout
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`)).status).toBe(200);

    // Logout writes durable revocation row to PostgreSQL (+ Redis fast path when connected)
    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body.loggedOut).toBe(true);
    expect(['postgres+redis', 'postgres']).toContain(logoutRes.body.revocation);

    const dbRow = await prisma.revokedToken.findUnique({ where: { jti: payload.jti } });
    expect(dbRow).not.toBeNull();

    // Simulate Redis restart / volatile key wipe by deleting the Redis revocation key
    const redis = getRedisClient();
    if (redis) {
      await redis.del(`jwt:revoked:${payload.jti}`);
    }

    // Revoked admin token MUST STILL BE REJECTED (401) via PostgreSQL fallback!
    const afterWipeRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(afterWipeRes.status).toBe(401);
  });

  it('starts the embedded provider sync scheduler exactly once and stops cleanly', () => {
    const origSync = env.CRICKET_SYNC_ENABLED;
    const origKey = env.CRICKETDATA_API_KEY;
    const origProvider = env.CRICKET_DATA_PROVIDER;

    // Force configured state safely for singleton lifecycle check (no outbound HTTP fires within 5s)
    (env as { CRICKET_SYNC_ENABLED: boolean }).CRICKET_SYNC_ENABLED = true;
    (env as { CRICKETDATA_API_KEY: string }).CRICKETDATA_API_KEY = '00000000-test-singleton-check-only';
    (env as { CRICKET_DATA_PROVIDER: string }).CRICKET_DATA_PROVIDER = 'cricketdata';
    resetProviderCacheForTest();

    try {
      const before = getSyncSchedulerStatus();
      const h1 = startProviderSyncScheduler();
      const h2 = startProviderSyncScheduler();
      const afterSecondStart = getSyncSchedulerStatus();

      expect(h1).toBe(h2);
      expect(afterSecondStart.active).toBe(true);
      expect(afterSecondStart.startCount).toBe(before.startCount + 1);

      h1.stop();
      // Calling stop again is a safe no-op
      h2.stop();
      expect(getSyncSchedulerStatus().active).toBe(false);
    } finally {
      (env as { CRICKET_SYNC_ENABLED: boolean }).CRICKET_SYNC_ENABLED = origSync;
      (env as { CRICKETDATA_API_KEY: string }).CRICKETDATA_API_KEY = origKey;
      (env as { CRICKET_DATA_PROVIDER: string }).CRICKET_DATA_PROVIDER = origProvider;
      resetProviderCacheForTest();
      vi.restoreAllMocks();
    }
  });

  it('keeps EMBED_SYNC_SCHEDULER disabled by default', () => {
    expect(env.EMBED_SYNC_SCHEDULER).toBe(false);
  });
});
