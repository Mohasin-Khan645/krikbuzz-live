import http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { eventBus } from '../src/lib/pubsub.js';
import { wsHub } from '../src/services/wsHub.js';
import { runProviderSyncCycle } from '../src/services/syncService.js';
import type {
  CricketDataProvider,
  ProviderBallDTO,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
} from '../src/providers/cricketDataProvider.js';

const app = createApp();
let server: http.Server;
let port = 0;

const TEST_PROVIDER = 'vitest-fixture-provider';
const TEST_SERIES_ID = `test-series-${Date.now()}`;
const LIVE_MATCH_PID = `live-${Date.now()}`;
const UPCOMING_MATCH_PID = `upc-${Date.now()}`;
const DONE_MATCH_PID = `done-${Date.now()}`;

const mockSeries: ProviderSeriesDTO[] = [
  {
    providerId: TEST_SERIES_ID,
    name: 'Test Bilateral Series 2026',
    shortName: 'TBS 2026',
    category: 'international',
    format: 'T20',
    status: 'live',
    isPopular: true,
    startDate: '2026-12-20T00:00:00.000Z',
    endDate: '2026-12-30T00:00:00.000Z',
  },
];

const mockFixtures: ProviderMatchDTO[] = [
  {
    providerId: UPCOMING_MATCH_PID,
    title: 'England vs New Zealand — 2nd T20',
    seriesProviderId: TEST_SERIES_ID,
    seriesName: 'Test Bilateral Series 2026',
    category: 'international',
    matchNumber: '2nd T20',
    venue: 'Lord\'s, London',
    format: 'T20',
    oversLimit: 20,
    status: 'upcoming',
    scheduledAt: '2026-12-28T14:00:00.000Z',
    teamA: { providerId: 'eng', name: 'England', shortName: 'ENG', flagCode: 'GB', isInternational: true },
    teamB: { providerId: 'nz', name: 'New Zealand', shortName: 'NZ', flagCode: 'NZ', isInternational: true },
  },
  {
    providerId: DONE_MATCH_PID,
    title: 'South Africa vs India — 1st ODI',
    seriesProviderId: TEST_SERIES_ID,
    seriesName: 'Test Bilateral Series 2026',
    category: 'international',
    matchNumber: '1st ODI',
    venue: 'Wanderers, Johannesburg',
    format: 'ODI',
    oversLimit: 50,
    status: 'completed',
    scheduledAt: '2026-12-21T08:00:00.000Z',
    resultText: 'India won by 4 wickets',
    teamA: { providerId: 'sa', name: 'South Africa', shortName: 'SA', flagCode: 'ZA', isInternational: true },
    teamB: { providerId: 'ind', name: 'India XI', shortName: 'IND', flagCode: 'IN', isInternational: true },
  },
];

const mockLive: ProviderMatchDTO[] = [
  {
    providerId: LIVE_MATCH_PID,
    title: 'England vs South Africa — Live T20',
    seriesProviderId: TEST_SERIES_ID,
    seriesName: 'Test Bilateral Series 2026',
    category: 'international',
    matchNumber: '3rd T20',
    venue: 'The Oval, London',
    format: 'T20',
    oversLimit: 20,
    status: 'live',
    scheduledAt: '2026-12-25T14:00:00.000Z',
    bbbEnabled: true,
    teamA: { providerId: 'eng', name: 'England', shortName: 'ENG', flagCode: 'GB', isInternational: true },
    teamB: { providerId: 'sa', name: 'South Africa', shortName: 'SA', flagCode: 'ZA', isInternational: true },
  },
];

const mockBalls: ProviderBallDTO[] = [
  {
    seq: 1,
    inningsNumber: 1,
    battingTeamShort: 'ENG',
    bowlingTeamShort: 'SA',
    overNumber: 1,
    ballInOver: 1,
    isLegal: true,
    batterName: 'J. Buttler',
    nonStrikerName: 'P. Salt',
    bowlerName: 'K. Rabada',
    runsOffBat: 4,
    extraRuns: 0,
    extraType: 'none',
    totalRuns: 4,
    isBoundary: true,
    isWicket: false,
    scoreAfter: 4,
    wicketsAfter: 0,
    legalBallsAfter: 1,
    shortCommentary: 'Crisp cover drive for four.',
  },
  {
    seq: 2,
    inningsNumber: 1,
    battingTeamShort: 'ENG',
    bowlingTeamShort: 'SA',
    overNumber: 1,
    ballInOver: 2,
    isLegal: true,
    batterName: 'J. Buttler',
    nonStrikerName: 'P. Salt',
    bowlerName: 'K. Rabada',
    runsOffBat: 0,
    extraRuns: 0,
    extraType: 'none',
    totalRuns: 0,
    isBoundary: false,
    isWicket: true,
    wicketType: 'bowled',
    dismissedBatter: 'J. Buttler',
    scoreAfter: 4,
    wicketsAfter: 1,
    legalBallsAfter: 2,
    shortCommentary: 'WICKET! Clean bowled.',
  },
];

const mockStandings: ProviderStandingDTO[] = [
  {
    seriesProviderId: TEST_SERIES_ID,
    groupName: 'Main',
    team: { providerId: 'eng', name: 'England', shortName: 'ENG', flagCode: 'GB', isInternational: true },
    played: 2,
    won: 2,
    lost: 0,
    tied: 0,
    noResult: 0,
    points: 4,
    netRunRate: 1.45,
    position: 1,
  },
  {
    seriesProviderId: TEST_SERIES_ID,
    groupName: 'Main',
    team: { providerId: 'sa', name: 'South Africa', shortName: 'SA', flagCode: 'ZA', isInternational: true },
    played: 2,
    won: 0,
    lost: 2,
    tied: 0,
    noResult: 0,
    points: 0,
    netRunRate: -1.45,
    position: 2,
  },
];

const testProvider: CricketDataProvider = {
  name: TEST_PROVIDER,
  isConfigured: () => true,
  getStatus: () => ({ name: TEST_PROVIDER, configured: true }),
  getSeries: async () => mockSeries,
  getFixtures: async () => mockFixtures,
  getLiveMatches: async () => mockLive,
  getMatchCommentary: async (matchPid) => (matchPid === LIVE_MATCH_PID ? mockBalls : []),
  getSeriesStandings: async (seriesPid) => (seriesPid === TEST_SERIES_ID ? mockStandings : []),
};

const liveMatchDbId = `${TEST_PROVIDER}-${LIVE_MATCH_PID}`.toLowerCase();
const upcMatchDbId = `${TEST_PROVIDER}-${UPCOMING_MATCH_PID}`.toLowerCase();
const doneMatchDbId = `${TEST_PROVIDER}-${DONE_MATCH_PID}`.toLowerCase();

beforeAll(async () => {
  await prisma.$connect();
  await eventBus.initSubscriber();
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
  // Clean up ONLY test-provider records — never touch demo or real rows!
  await prisma.match.deleteMany({ where: { providerName: TEST_PROVIDER } });
  await prisma.series.deleteMany({ where: { providerName: TEST_PROVIDER } });
  await prisma.team.deleteMany({ where: { providerName: TEST_PROVIDER, shortName: { in: ['ENG', 'NZ', 'SA'] } } });
  await prisma.providerSyncLog.deleteMany({ where: { providerName: TEST_PROVIDER } });
  await eventBus.close();
  await prisma.$disconnect();
});

describe('Platform Evolution — Multi-Match, Provider Sync, Series & WS Isolation', () => {
  it('GET /api/health/ready reports database and event bus health', async () => {
    const res = await request(app).get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.db).toBe('connected');
    expect(typeof res.body.provider.configured).toBe('boolean');
  });

  it('syncs series, standings, upcoming fixtures, completed results, and live balls idempotently', async () => {
    const first = await runProviderSyncCycle(testProvider);
    expect(first.status).toBe('ok');
    expect(first.processed).toBeGreaterThanOrEqual(7);

    // Run sync a second time: duplicate balls MUST NOT be inserted!
    const second = await runProviderSyncCycle(testProvider);
    expect(second.status).toBe('ok');

    const storedBalls = await prisma.ball.findMany({ where: { matchId: liveMatchDbId } });
    expect(storedBalls).toHaveLength(2);
  });

  it('supports match discovery filters (status, category, team, search, date)', async () => {
    const upcoming = await request(app).get('/api/matches?status=upcoming&category=international');
    expect(upcoming.status).toBe(200);
    expect(upcoming.body.matches.some((m: { id: string }) => m.id === upcMatchDbId)).toBe(true);

    const completed = await request(app).get('/api/matches?status=completed&team=SA');
    expect(completed.status).toBe(200);
    expect(completed.body.matches.some((m: { id: string }) => m.id === doneMatchDbId)).toBe(true);

    const byDate = await request(app).get('/api/matches?date=2026-12-28');
    expect(byDate.status).toBe(200);
    expect(byDate.body.matches.some((m: { id: string }) => m.id === upcMatchDbId)).toBe(true);

    const search = await request(app).get('/api/matches?q=Wanderers');
    expect(search.status).toBe(200);
    expect(search.body.matches.some((m: { id: string }) => m.id === doneMatchDbId)).toBe(true);
  });

  it('serves normalized series, fixtures, and points table standings', async () => {
    const listRes = await request(app).get('/api/series?category=international');
    expect(listRes.status).toBe(200);
    const series = listRes.body.series.find((s: { name: string }) => s.name === 'Test Bilateral Series 2026');
    expect(series).toBeDefined();

    const detailRes = await request(app).get(`/api/series/${series.id}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.series.matches.length).toBeGreaterThanOrEqual(3);
    expect(detailRes.body.series.standings).toHaveLength(2);
    expect(detailRes.body.series.standings[0].team.shortName).toBe('ENG');
    expect(detailRes.body.series.standings[0].points).toBe(4);
  });

  it('keeps WebSocket rooms strictly isolated between simultaneous matches', async () => {
    const roomALogs: Array<{ matchId: string; seq: number }> = [];
    const roomBLogs: Array<{ matchId: string; seq: number }> = [];

    let resolveRoomAReplay!: () => void;
    let resolveRoomBConnected!: () => void;
    let resolveRoomBPong!: () => void;
    const roomAReplayDone = new Promise<void>((resolve) => {
      resolveRoomAReplay = resolve;
    });
    const roomBConnected = new Promise<void>((resolve) => {
      resolveRoomBConnected = resolve;
    });
    const roomBPong = new Promise<void>((resolve) => {
      resolveRoomBPong = resolve;
    });

    const wsA = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${liveMatchDbId}&since=0`);
    const wsB = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${upcMatchDbId}&since=0`);

    // Attach listeners BEFORE sockets open so fast initial replay frames are never missed.
    wsA.on('message', (d) => {
      const m = JSON.parse(d.toString()) as { type: string; matchId?: string; seq?: number };
      if (m.type === 'ball' && m.matchId && typeof m.seq === 'number') {
        roomALogs.push({ matchId: m.matchId, seq: m.seq });
        if (roomALogs.length === 2) resolveRoomAReplay();
      }
    });
    wsB.on('message', (d) => {
      const m = JSON.parse(d.toString()) as { type: string; matchId?: string; seq?: number };
      if (m.type === 'connected') resolveRoomBConnected();
      if (m.type === 'pong') resolveRoomBPong();
      if (m.type === 'ball' && m.matchId && typeof m.seq === 'number') {
        roomBLogs.push({ matchId: m.matchId, seq: m.seq });
      }
    });

    try {
      await Promise.race([
        Promise.all([roomAReplayDone, roomBConnected]),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for WebSocket replay/connected frames')), 5000)
        ),
      ]);

      // Send a ping/pong barrier on Room B after Room A replay completes to flush any in-flight frames.
      wsB.send(JSON.stringify({ type: 'ping' }));
      await Promise.race([
        roomBPong,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for Room B pong barrier')), 5000)
        ),
      ]);

      // Room A receives its 2 balls in ascending sequence with zero duplicates; Room B receives zero balls.
      expect(roomALogs).toHaveLength(2);
      expect(roomALogs.every((e) => e.matchId === liveMatchDbId)).toBe(true);
      expect(roomALogs.map((e) => e.seq)).toEqual([1, 2]);
      expect(new Set(roomALogs.map((e) => e.seq)).size).toBe(2);
      expect(roomBLogs).toHaveLength(0);
    } finally {
      wsA.close();
      wsB.close();
    }
  });

  it('returns accurate scorecard derived from synced provider deliveries', async () => {
    const detail = await request(app).get(`/api/matches/${liveMatchDbId}`);
    expect(detail.status).toBe(200);
    const sc = detail.body.match.scorecards[0];
    expect(sc.totalRuns).toBe(4);
    expect(sc.wickets).toBe(1);
    expect(sc.legalBalls).toBe(2);
    expect(sc.overs).toBe('0.2');
  });
});
