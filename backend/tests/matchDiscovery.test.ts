import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import {
  normalizeMatchStatus,
  parseProviderUtcTimestamp,
  utcDateRangeForLocalDate,
} from '../src/services/matchStatus.js';
import { syncDiscoveryMatches } from '../src/services/syncService.js';
import { cacheDelPrefix } from '../src/lib/cache.js';
import type { CricketDataProvider } from '../src/providers/cricketDataProvider.js';

const app = createApp();
const runId = Date.now();
const adminEmail = process.env.ADMIN_EMAIL || 'admin@krikbuzz.live';
const adminPassword = process.env.ADMIN_PASSWORD || 'ChangeMeAdmin!2026';
const fanEmail = `disc-fan-${runId}@krikbuzz.live`;

let adminToken = '';
let fanToken = '';
const createdMatchIds: string[] = [];
const providerTag = `disc-test-${runId}`;

beforeAll(async () => {
  await prisma.$connect();

  const adminRes = await request(app).post('/api/auth/login').send({
    email: adminEmail,
    password: adminPassword,
  });
  adminToken = adminRes.body.token;

  const fanRes = await request(app).post('/api/auth/signup').send({
    name: 'Discovery Fan',
    email: fanEmail,
    password: 'FanPassword!123',
    confirmPassword: 'FanPassword!123',
  });
  fanToken = fanRes.body.token;
});

afterAll(async () => {
  if (createdMatchIds.length > 0) {
    await prisma.match.deleteMany({ where: { id: { in: createdMatchIds } } });
  }
  await prisma.match.deleteMany({ where: { providerName: providerTag } });
  await prisma.series.deleteMany({ where: { providerName: providerTag } });
  await prisma.team.deleteMany({ where: { providerName: providerTag } });
  await prisma.team.deleteMany({ where: { shortName: { in: [`TA${runId % 100}`, `TB${runId % 100}`] } } });
  await prisma.providerSyncLog.deleteMany({ where: { providerName: providerTag } });
  await prisma.user.deleteMany({ where: { email: fanEmail } });
  await cacheDelPrefix('matches:');
  await prisma.$disconnect();
});

describe('Match Discovery, Status Normalization, Timezones & Admin Fixture Lifecycle', () => {
  it('normalizes CricketData statuses safely without falsely marking pre-start or non-live matches LIVE', () => {
    expect(
      normalizeMatchStatus({ statusText: 'Match not started', matchStarted: false, matchEnded: false })
    ).toBe('upcoming');
    // Real CricketData bug observed on TBC playoff fixture: matchStarted=true with "Match starts at ..."
    expect(
      normalizeMatchStatus({
        statusText: 'Match starts at Dec 21, 02:30 GMT',
        matchStarted: true,
        matchEnded: false,
      })
    ).toBe('upcoming');
    expect(
      normalizeMatchStatus({ statusText: 'Innings Break', matchStarted: true, matchEnded: false })
    ).toBe('live');
    expect(
      normalizeMatchStatus({ statusText: 'Jammu and Kashmir opt to bat', matchStarted: true, matchEnded: false })
    ).toBe('live');
    expect(
      normalizeMatchStatus({ statusText: 'India won by 6 wkts', matchStarted: true, matchEnded: true })
    ).toBe('completed');
    expect(
      normalizeMatchStatus({ statusText: 'Match abandoned due to rain', matchStarted: true, matchEnded: false })
    ).toBe('abandoned');
    expect(
      normalizeMatchStatus({ statusText: 'No result', matchStarted: true, matchEnded: true })
    ).toBe('abandoned');
    expect(
      normalizeMatchStatus({ statusText: 'Match cancelled', matchStarted: false, matchEnded: false })
    ).toBe('cancelled');
    expect(
      normalizeMatchStatus({ statusText: 'Match postponed', matchStarted: false, matchEnded: false })
    ).toBe('postponed');
    // Never mark a match live or completed simply because flags are missing
    expect(normalizeMatchStatus({ statusText: '', matchStarted: false, matchEnded: false })).toBe('upcoming');
  });

  it('parses provider UTC timestamps without local-TZ drift and computes IST date boundaries accurately', () => {
    expect(parseProviderUtcTimestamp('2026-12-27T03:30:00', '2026-12-27')).toBe('2026-12-27T03:30:00.000Z');
    expect(parseProviderUtcTimestamp('2026-12-26T20:00:00', '2026-12-26')).toBe('2026-12-26T20:00:00.000Z');
    expect(parseProviderUtcTimestamp(null, '2026-12-29')).toBe('2026-12-29T00:00:00.000Z');
    expect(parseProviderUtcTimestamp(null, null)).toBeUndefined();

    // 2026-12-27 in IST (UTC+05:30) spans 2026-12-26T18:30:00.000Z .. 2026-12-27T18:29:59.999Z
    const istRange = utcDateRangeForLocalDate('2026-12-27', 330)!;
    expect(istRange.gte.toISOString()).toBe('2026-12-26T18:30:00.000Z');
    expect(istRange.lte.toISOString()).toBe('2026-12-27T18:29:59.999Z');

    // A match starting at 2026-12-26T20:00:00Z (01:30 AM IST Dec 27) falls inside IST Dec 27
    const istBoundaryMatch = Date.parse('2026-12-26T20:00:00.000Z');
    expect(istBoundaryMatch >= istRange.gte.getTime() && istBoundaryMatch <= istRange.lte.getTime()).toBe(true);

    // UTC Dec 27 does NOT include 2026-12-26T20:00:00Z
    const utcRange = utcDateRangeForLocalDate('2026-12-27', 0)!;
    expect(istBoundaryMatch >= utcRange.gte.getTime()).toBe(false);
  });

  it('syncs live, upcoming, completed, and abandoned matches with deduplication and partial-failure resilience', async () => {
    const sharedId = `${providerTag}-dup-1`;
    const upcomingEarly = `${providerTag}-up-early`;
    const upcomingLate = `${providerTag}-up-late`;
    const abandonedId = `${providerTag}-abnd-1`;

    const mockProvider: CricketDataProvider = {
      name: providerTag,
      isConfigured: () => true,
      getStatus: () => ({ name: providerTag, configured: true }),
      getSeries: async () => [],
      getLiveMatches: async () => [
        {
          providerId: sharedId,
          title: 'Alpha vs Beta Live',
          seriesProviderId: `${providerTag}-series`,
          seriesName: 'Test Discovery Series',
          category: 'international',
          venue: 'Mumbai',
          format: 'T20',
          oversLimit: 20,
          status: 'live',
          statusText: 'Innings Break',
          scheduledAt: '2026-12-27T08:00:00.000Z',
          teamA: { providerId: `${providerTag}-a`, name: 'Alpha XI', shortName: `D1${runId % 99}` },
          teamB: { providerId: `${providerTag}-b`, name: 'Beta XI', shortName: `D2${runId % 99}` },
          bbbEnabled: false,
        },
        {
          providerId: abandonedId,
          title: 'Alpha vs Beta Abandoned',
          seriesName: 'Test Discovery Series',
          category: 'international',
          venue: 'Pune',
          format: 'ODI',
          oversLimit: 50,
          status: 'abandoned',
          statusText: 'Match abandoned due to rain',
          resultText: 'Match abandoned due to rain',
          scheduledAt: '2026-12-26T20:00:00.000Z', // 01:30 AM IST Dec 27
          teamA: { providerId: `${providerTag}-a`, name: 'Alpha XI', shortName: `D1${runId % 99}` },
          teamB: { providerId: `${providerTag}-b`, name: 'Beta XI', shortName: `D2${runId % 99}` },
        },
      ],
      getFixtures: async () => [
        // Duplicate providerId also present in liveMatches — must NOT create a duplicate row
        {
          providerId: sharedId,
          title: 'Alpha vs Beta Live',
          seriesName: 'Test Discovery Series',
          category: 'international',
          venue: 'Mumbai',
          format: 'T20',
          oversLimit: 20,
          status: 'upcoming',
          scheduledAt: '2026-12-27T08:00:00.000Z',
          teamA: { providerId: `${providerTag}-a`, name: 'Alpha XI', shortName: `D1${runId % 99}` },
          teamB: { providerId: `${providerTag}-b`, name: 'Beta XI', shortName: `D2${runId % 99}` },
        },
        {
          providerId: upcomingLate,
          title: 'Upcoming Late',
          seriesName: 'Test Discovery Series',
          category: 'international',
          venue: 'Delhi',
          format: 'T20',
          oversLimit: 20,
          status: 'upcoming',
          scheduledAt: '2026-12-30T14:00:00.000Z',
          teamA: { providerId: `${providerTag}-a`, name: 'Alpha XI', shortName: `D1${runId % 99}` },
          teamB: { providerId: `${providerTag}-b`, name: 'Beta XI', shortName: `D2${runId % 99}` },
        },
        {
          providerId: upcomingEarly,
          title: 'Upcoming Early',
          seriesName: 'Test Discovery Series',
          category: 'international',
          venue: 'Kolkata',
          format: 'T20',
          oversLimit: 20,
          status: 'upcoming',
          scheduledAt: '2026-12-28T14:00:00.000Z',
          teamA: { providerId: `${providerTag}-a`, name: 'Alpha XI', shortName: `D1${runId % 99}` },
          teamB: { providerId: `${providerTag}-b`, name: 'Beta XI', shortName: `D2${runId % 99}` },
        },
      ],
      getMatchCommentary: async () => [],
      getSeriesStandings: async () => [],
    };

    const res = await syncDiscoveryMatches(mockProvider);
    expect(res.status).toBe('ok');
    expect(res.processed).toBe(4);

    // Deduplication check
    const dupRows = await prisma.match.findMany({
      where: { providerName: providerTag, providerId: sharedId },
    });
    expect(dupRows).toHaveLength(1);
    expect(dupRows[0].status).toBe('live');

    // Public discovery excludes demo matches
    const publicRes = await request(app).get('/api/matches?includeDemo=false&limit=100');
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.matches.some((m: { id: string; isDemo: boolean }) => m.id === 'demo' || m.isDemo)).toBe(false);

    // Upcoming ordering: earliest first
    const upRes = await request(app).get('/api/matches?status=upcoming&includeDemo=false&limit=100');
    expect(upRes.status).toBe(200);
    const upTitles = upRes.body.matches.map((m: { title: string }) => m.title);
    expect(upTitles.indexOf('Upcoming Early')).toBeLessThan(upTitles.indexOf('Upcoming Late'));

    // IST boundary query finds 2026-12-26T20:00:00Z match on 2026-12-27 IST
    const istRes = await request(app).get('/api/matches?date=2026-12-27&tzOffsetMinutes=330&includeDemo=false');
    expect(istRes.status).toBe(200);
    expect(istRes.body.matches.some((m: { title: string }) => m.title === 'Alpha vs Beta Abandoned')).toBe(true);

    // Partial provider failure (currentMatches throws, fixtures still sync)
    const partialRes = await syncDiscoveryMatches({
      ...mockProvider,
      getLiveMatches: async () => {
        throw new Error('simulated upstream timeout');
      },
    });
    expect(partialRes.status).toBe('ok');
    expect(partialRes.fixturesFetched).toBe(3);

    // Cleanup synthetic team codes created in this test
    await prisma.team.deleteMany({ where: { shortName: { in: [`D1${runId % 99}`, `D2${runId % 99}`] } } });
  });

  it('supports admin-managed fixture creation and UPCOMING -> LIVE -> COMPLETED lifecycle with RBAC', async () => {
    const shortA = `TA${runId % 100}`;
    const shortB = `TB${runId % 100}`;
    const payload = {
      teamAName: 'Admin Alpha',
      teamAShort: shortA,
      teamBName: 'Admin Beta',
      teamBShort: shortB,
      venue: 'Test Ground',
      seriesName: 'Admin Test Series',
      format: 'T20',
      oversLimit: 20,
      scheduledAt: '2026-12-31T14:00:00.000Z',
    };

    // RBAC checks
    expect((await request(app).post('/api/admin/matches').send(payload)).status).toBe(401);
    expect((await request(app).post('/api/admin/matches').set('Authorization', `Bearer ${fanToken}`).send(payload)).status).toBe(403);

    // Create upcoming fixture
    const createRes = await request(app)
      .post('/api/admin/matches')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(payload);
    expect(createRes.status).toBe(201);
    const matchId = createRes.body.match.id as string;
    createdMatchIds.push(matchId);
    expect(createRes.body.match.status).toBe('upcoming');

    // Cannot score while upcoming
    const blockedScore = await request(app)
      .post(`/api/admin/matches/${matchId}/deliveries`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'A1', nonStriker: 'A2', bowler: 'B1', runsOffBat: 1, extraType: 'none', extraRuns: 0 });
    expect(blockedScore.status).toBe(409);

    // Transition UPCOMING -> LIVE
    const startRes = await request(app)
      .patch(`/api/admin/matches/${matchId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'live', tossWinner: 'Admin Alpha', tossDecision: 'bat' });
    expect(startRes.status).toBe(200);
    expect(startRes.body.match.status).toBe('live');

    // Score one legal delivery while LIVE
    const scoreRes = await request(app)
      .post(`/api/admin/matches/${matchId}/deliveries`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'A1', nonStriker: 'A2', bowler: 'B1', runsOffBat: 4, extraType: 'none', extraRuns: 0 });
    expect(scoreRes.status).toBe(201);
    expect(scoreRes.body.ball.scoreAfter).toBe(4);

    // Transition LIVE -> COMPLETED
    const finishRes = await request(app)
      .patch(`/api/admin/matches/${matchId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'completed', resultText: 'Admin Alpha won' });
    expect(finishRes.status).toBe(200);
    expect(finishRes.body.match.status).toBe('completed');

    // Cannot score after COMPLETED
    const afterScore = await request(app)
      .post(`/api/admin/matches/${matchId}/deliveries`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ striker: 'A1', nonStriker: 'A2', bowler: 'B1', runsOffBat: 1, extraType: 'none', extraRuns: 0 });
    expect(afterScore.status).toBe(409);
  });
});
