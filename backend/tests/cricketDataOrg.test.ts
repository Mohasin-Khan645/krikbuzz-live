import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import {
  CricketDataOrgProvider,
  deriveTeamShortName,
  normalizeCricketDataMatch,
  normalizeInningsLabel,
  oversDecimalToLegalBalls,
  stripProviderApiKey,
} from '../src/providers/cricketDataOrgProvider.js';
import {
  getProviderQuotaStatus,
  reconcileProviderReportedQuota,
  reserveProviderHit,
  resetProviderQuotaForTest,
} from '../src/lib/providerQuota.js';
import { deriveDataSourceType, syncCurrentMatchesOnly } from '../src/services/syncService.js';
import { cacheDelPrefix } from '../src/lib/cache.js';

const FAKE_KEY = '00000000-1111-2222-3333-444444444444';
const app = createApp();
const runId = Date.now();
const fanEmail = `cd-fan-${runId}@krikbuzz.live`;
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';
const TEST_MATCH_PID = `cd-test-match-${runId}`;
let fanToken = '';
let adminToken = '';

beforeAll(async () => {
  await prisma.$connect();
  resetProviderQuotaForTest();

  const fanRes = await request(app).post('/api/auth/signup').send({
    name: 'CD Fan',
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

afterEach(async () => {
  vi.restoreAllMocks();
  resetProviderQuotaForTest();
  await cacheDelPrefix('cricketdata:');
});

afterAll(async () => {
  await prisma.match.deleteMany({ where: { providerName: 'cricketdata', providerId: TEST_MATCH_PID } });
  await prisma.team.deleteMany({ where: { providerName: 'cricketdata', shortName: { in: ['QAT', 'UZB'] } } });
  await prisma.providerSyncLog.deleteMany({ where: { providerName: 'cricketdata' } });
  await prisma.user.deleteMany({ where: { email: fanEmail } });
  await prisma.$disconnect();
});

describe('Stage 6 — CricketData.org Provider, Normalization, Quota & Attribution', () => {
  it('strips echoed top-level apikey immediately from responses', () => {
    const cleaned = stripProviderApiKey({
      apikey: FAKE_KEY,
      status: 'success',
      data: [{ id: '1' }],
    });
    expect(cleaned).not.toHaveProperty('apikey');
    expect(JSON.stringify(cleaned)).not.toContain(FAKE_KEY);
  });

  it('converts decimal overs to legal balls without floating-point errors and rejects invalid ball digits', () => {
    expect(oversDecimalToLegalBalls(0)).toBe(0);
    expect(oversDecimalToLegalBalls('0.0')).toBe(0);
    expect(oversDecimalToLegalBalls(14.2)).toBe(86);
    expect(oversDecimalToLegalBalls('14.20')).toBe(86);
    expect(oversDecimalToLegalBalls(19.5)).toBe(119);
    expect(oversDecimalToLegalBalls(20)).toBe(120);
    expect(oversDecimalToLegalBalls(14.6)).toBeNull();
    expect(oversDecimalToLegalBalls(14.7)).toBeNull();
    expect(oversDecimalToLegalBalls(-1.2)).toBeNull();
    expect(oversDecimalToLegalBalls(null)).toBeNull();
    expect(oversDecimalToLegalBalls(undefined)).toBeNull();
    expect(oversDecimalToLegalBalls('abc')).toBeNull();
  });

  it('derives deterministic team shortnames and normalizes messy innings labels', () => {
    expect(deriveTeamShortName('Thailand', 'THAI')).toBe('THAI');
    expect(deriveTeamShortName('Uzbekistan')).toBe('UZB');
    expect(deriveTeamShortName('South Africa')).toBe('SA');
    expect(deriveTeamShortName('')).toBe('TBD');

    expect(normalizeInningsLabel('uzbekistan Inning 1', 'Thailand', 'Uzbekistan', 0)).toBe('Uzbekistan Innings 1');
    expect(normalizeInningsLabel('Thailand,Uzbekistan Inning 1', 'Thailand', 'Uzbekistan', 1)).toBe('Thailand Innings 1');
    expect(normalizeInningsLabel('', 'Thailand', 'Uzbekistan', 0)).toBe('Innings 1');
  });

  it('normalizes missing score fields and gates bbbEnabled=false vs bbbEnabled=true strictly', async () => {
    const normalized = normalizeCricketDataMatch({
      id: TEST_MATCH_PID,
      name: 'QA Team vs Uzbekistan, 1st T20I, Uzbekistan tour of QA, 2026',
      matchType: 't20',
      teams: ['QA Team', 'Uzbekistan'],
      teamInfo: [{ name: 'QA Team', shortname: 'QAT' }, { name: 'Uzbekistan' }],
      score: null,
      bbbEnabled: false,
      matchStarted: true,
      matchEnded: false,
    });
    expect(normalized).not.toBeNull();
    expect(normalized!.teamB.shortName).toBe('UZB');
    expect(normalized!.bbbEnabled).toBe(false);
    expect(normalized!.scoreSummary).toEqual([]);

    const provider = new CricketDataOrgProvider({ apiKey: FAKE_KEY, hardLimit: 80 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // bbbEnabled=false -> ZERO outbound fetch calls!
    provider.setMatchBbbEnabled(TEST_MATCH_PID, false);
    expect(await provider.getMatchCommentary(TEST_MATCH_PID, 0)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // bbbEnabled=undefined (not yet registered / missing from provider) -> ZERO outbound fetch calls!
    const freshProvider = new CricketDataOrgProvider({ apiKey: FAKE_KEY, hardLimit: 80 });
    expect(await freshProvider.getMatchCommentary(`unknown-${TEST_MATCH_PID}`, 0)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Match normalized with undefined bbbEnabled defaults strictly to false
    const missingBbb = normalizeCricketDataMatch({
      id: `nobbb-${TEST_MATCH_PID}`,
      name: 'Alpha vs Beta, 1st T20',
      teams: ['Alpha', 'Beta'],
      matchStarted: true,
      matchEnded: false,
    });
    expect(missingBbb?.bbbEnabled).toBe(false);

    // runProviderSyncCycle skips getMatchCommentary when bbbEnabled is undefined or false
    const commSpy = vi.fn(async () => []);
    const { runProviderSyncCycle } = await import('../src/services/syncService.js');
    await runProviderSyncCycle({
      name: 'cricketdata-noop',
      isConfigured: () => true,
      getStatus: () => ({ name: 'cricketdata-noop', configured: true }),
      getSeries: async () => [],
      getFixtures: async () => [],
      getLiveMatches: async () => [
        {
          providerId: `undef-${runId}`,
          title: 'Undef BBB Match',
          seriesName: 'Test',
          category: 'international',
          venue: 'Test',
          format: 'T20',
          oversLimit: 20,
          status: 'live',
          bbbEnabled: undefined,
          teamA: { providerId: 'qa', name: 'QA Team', shortName: 'QAT' },
          teamB: { providerId: 'uz', name: 'Uzbekistan', shortName: 'UZB' },
        },
      ],
      getMatchCommentary: commSpy,
      getSeriesStandings: async () => [],
    });
    expect(commSpy).not.toHaveBeenCalled();
    await prisma.match.deleteMany({ where: { providerName: 'cricketdata-noop', providerId: `undef-${runId}` } });
    await prisma.providerSyncLog.deleteMany({ where: { providerName: 'cricketdata-noop' } });

    // bbbEnabled=true -> calls /match_bbb
    provider.setMatchBbbEnabled(TEST_MATCH_PID, true);
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          apikey: FAKE_KEY,
          status: 'success',
          data: { bbb: [{ seq: 1, over: 1, ball: 1, runs: 4, commentary: 'Four!' }] },
          info: { hitsToday: 2, hitsLimit: 100 },
        }),
        { status: 200 }
      )
    );
    const balls = await provider.getMatchCommentary(TEST_MATCH_PID, 0);
    expect(balls).toHaveLength(1);
    expect(balls[0].totalRuns).toBe(4);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('handles invalid API key, HTTP 429, timeout, and provider errors without leaking the API key', async () => {
    const provider = new CricketDataOrgProvider({ apiKey: FAKE_KEY, timeoutMs: 200, hardLimit: 80 });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Invalid key via HTTP 401
    fetchSpy.mockResolvedValueOnce(new Response(`Invalid ${FAKE_KEY}`, { status: 401 }));
    await expect(provider.getLiveMatches()).rejects.toThrow(/authentication failed/i);

    // API-level failure status echoing key
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ apikey: FAKE_KEY, status: 'failure', reason: `Bad key ${FAKE_KEY}` }), { status: 200 })
    );
    try {
      await provider.getLiveMatches();
      expect.unreachable('should throw');
    } catch (err) {
      expect(String(err)).not.toContain(FAKE_KEY);
    }

    // Timeout
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    fetchSpy.mockRejectedValueOnce(abortErr);
    await expect(provider.getLiveMatches()).rejects.toThrow(/timed out/i);

    // HTTP 429
    fetchSpy.mockResolvedValueOnce(new Response('Limit', { status: 429 }));
    await expect(provider.getLiveMatches()).rejects.toThrow(/429/);
  });

  it('enforces daily quota hard limit strictly under concurrency and reconciles provider hitsToday', async () => {
    const qTest = `cricketdata-test-${runId}`;
    const reservations = await Promise.all(
      Array.from({ length: 15 }, () => reserveProviderHit(qTest, 5))
    );
    const allowedCount = reservations.filter((r) => r.allowed).length;
    const blockedCount = reservations.filter((r) => !r.allowed).length;
    expect(allowedCount).toBe(5);
    expect(blockedCount).toBe(10);

    await reconcileProviderReportedQuota(qTest, 82, 100);
    // Stale lower report must NOT roll back counter below 82
    await reconcileProviderReportedQuota(qTest, 12, 100);
    const status = await getProviderQuotaStatus(qTest, 80);
    expect(status.usedToday).toBe(82);
    expect(status.remaining).toBe(0);
    expect(status.blocked).toBe(true);

    // Reconciliation matching current reserved count must NOT double count
    const qk = `cricketdata-nodup-${runId}`;
    const r1 = await reserveProviderHit(qk, 80);
    expect(r1.usedToday).toBe(1);
    await reconcileProviderReportedQuota(qk, 1, 100);
    const stNoDup = await getProviderQuotaStatus(qk, 80);
    expect(stNoDup.usedToday).toBe(1);
    expect(stNoDup.remaining).toBe(79);
  });

  it('syncs currentMatches idempotently without duplicating records or overwriting demo match', async () => {
    const provider = new CricketDataOrgProvider({ apiKey: FAKE_KEY, hardLimit: 80 });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          apikey: FAKE_KEY,
          status: 'success',
          info: { hitsToday: 1, hitsLimit: 100 },
          data: [
            {
              id: TEST_MATCH_PID,
              name: 'QA Team vs Uzbekistan, 1st T20I, Uzbekistan tour of QA, 2026',
              matchType: 't20',
              status: 'Live',
              venue: 'Bangkok',
              date: '2026-12-27',
              teams: ['QA Team', 'Uzbekistan'],
              teamInfo: [{ name: 'QA Team', shortname: 'QAT' }, { name: 'Uzbekistan' }],
              score: [{ r: 45, w: 1, o: 5.3, inning: 'uzbekistan Inning 1' }],
              bbbEnabled: false,
              matchStarted: true,
              matchEnded: false,
            },
          ],
        }),
        { status: 200 }
      )
    );

    const first = await syncCurrentMatchesOnly(provider);
    const second = await syncCurrentMatchesOnly(provider);
    expect(first.status).toBe('ok');
    expect(second.status).toBe('ok');

    const stored = await prisma.match.findMany({
      where: { providerName: 'cricketdata', providerId: TEST_MATCH_PID },
    });
    expect(stored).toHaveLength(1);
    expect(deriveDataSourceType(stored[0])).toBe('CRICKETDATA');

    const demo = await prisma.match.findUniqueOrThrow({ where: { id: 'demo' } });
    expect(deriveDataSourceType(demo)).toBe('SIMULATED_DEMO');

    // Verify no fake Ball rows were created from summary score
    const fakeBalls = await prisma.ball.count({ where: { matchId: stored[0].id } });
    expect(fakeBalls).toBe(0);
  });

  it('protects admin provider status and manual sync endpoints with RBAC and never exposes keys', async () => {
    expect((await request(app).get('/api/admin/provider')).status).toBe(401);
    expect((await request(app).get('/api/admin/provider').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
    const ov = await request(app).get('/api/admin/provider').set('Authorization', `Bearer ${adminToken}`);
    expect(ov.status).toBe(200);
    expect(ov.body).toHaveProperty('quota');
    expect(ov.body).toHaveProperty('provider');
    expect(JSON.stringify(ov.body)).not.toContain('apikey');
    expect(JSON.stringify(ov.body)).not.toContain(FAKE_KEY);

    expect((await request(app).post('/api/admin/provider/sync')).status).toBe(401);
    expect((await request(app).post('/api/admin/provider/sync').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403);
  });
});
