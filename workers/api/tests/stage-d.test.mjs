import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';
import { Miniflare, convertV4MiniflareOptions } from '../node_modules/miniflare/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(WORKER_ROOT, 'migrations');
const JWT_SECRET = 'stage-d-test-jwt-secret-min-32-chars!!';
const ALLOWED_ORIGIN = 'https://app.krikbuzz.live';

let tmpDir;
let bundlePath;
let mf;

// Wrapper test entrypoint that re-exports the real Worker untouched AND adds
// test-only internal endpoints (never present in production src/index.ts) so we
// can execute all 13 retrieval tools, CricketData helpers, queue consumer,
// and cron handler directly inside real workerd + D1.
const TEST_HARNESS_SOURCE = `
import worker, { MatchRoomDO, CoordinatorDO } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'index.ts').replace(/\\/g, '/'))};
import { executeCricketTool, CRICKET_TOOL_DECLARATIONS } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'cricketTools.ts').replace(/\\/g, '/'))};
import { setLegacyBcryptVerifier, verifyPasswordWithMigration, hashPasswordPbkdf2 } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'utils', 'password.ts').replace(/\\/g, '/'))};
import {
  computeInningsScorecard,
  formatOvers,
  getNextDeliverySlot,
  isLegalDelivery,
  scorePrediction,
  ballChipLabel,
  calculateRunRate,
  calculateRequiredRunRate,
} from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'cricketEngine.ts').replace(/\\/g, '/'))};
import {
  stripProviderApiKey,
  oversDecimalToLegalBalls,
  deriveTeamShortName,
  normalizeInningsLabel,
  normalizeCricketDataMatch,
  CricketDataOrgProvider,
} from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'providers', 'cricketDataOrgProvider.ts').replace(/\\/g, '/'))};
import { normalizeMatchStatus, parseProviderUtcTimestamp } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'matchStatus.ts').replace(/\\/g, '/'))};
import { handleQueueBatch, handleScheduledCron } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'queueConsumer.ts').replace(/\\/g, '/'))};
import { syncDiscoveryMatches } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'syncService.ts').replace(/\\/g, '/'))};

export { MatchRoomDO, CoordinatorDO };

// Test-only bcrypt verifier hook strictly for validating progressive migration path
setLegacyBcryptVerifier(async (password, hash) => {
  return hash === '$2b$12$legacytestvalidhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' && password === 'LegacyPass!9';
});

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__test/oversized-body') {
      const size = 1024 * 1024 + 50;
      const payload = 'x'.repeat(size);

      // 1. Standard oversized POST with explicit Content-Length header
      const resWithHeader = await worker.fetch(
        new Request('https://api.krikbuzz.live/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(size) },
          body: payload,
        }),
        env,
        ctx
      );

      // 2. Chunked/streamed oversized POST without Content-Length header (verifies streaming byte cap & early cancel)
      const encoded = new TextEncoder().encode(payload);
      const chunkSize = 64 * 1024;
      let offset = 0;
      let chunksSent = 0;
      let cancelled = false;
      const stream = new ReadableStream({
        pull(controller) {
          if (cancelled || offset >= encoded.byteLength + chunkSize * 8) {
            controller.close();
            return;
          }
          const slice =
            offset < encoded.byteLength
              ? encoded.subarray(offset, offset + chunkSize)
              : new Uint8Array(chunkSize);
          offset += chunkSize;
          chunksSent += 1;
          controller.enqueue(slice);
        },
        cancel() {
          cancelled = true;
        },
      });
      const resStreamed = await worker.fetch(
        new Request('https://api.krikbuzz.live/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: stream,
        }),
        env,
        ctx
      );

      return Response.json({
        withHeaderStatus: resWithHeader.status,
        withHeaderBody: await resWithHeader.json(),
        streamedStatus: resStreamed.status,
        streamedBody: await resStreamed.json(),
        streamCancelledEarly: cancelled,
        chunksSent,
        totalPlannedChunks: Math.ceil((encoded.byteLength + chunkSize * 8) / chunkSize),
      });
    }
    if (url.pathname === '/__test/tools') {
      const body = await request.json();
      const result = await executeCricketTool(env, body.tool, body.args || {}, body.ctx || {});
      return Response.json({
        toolCount: CRICKET_TOOL_DECLARATIONS.length,
        toolNames: CRICKET_TOOL_DECLARATIONS.map((t) => t.name),
        result,
      });
    }
    if (url.pathname === '/__test/engine') {
      const body = await request.json();
      return Response.json({
        overs: formatOvers(body.legalBalls ?? 86),
        legalWide: isLegalDelivery('wide'),
        legalNoball: isLegalDelivery('noball'),
        legalBye: isLegalDelivery('bye'),
        legalLegbye: isLegalDelivery('legbye'),
        slot: getNextDeliverySlot(5, true),
        slotWide: getNextDeliverySlot(5, false),
        rr: calculateRunRate(45, 30),
        rrr: calculateRequiredRunRate(180, 120, 60, 20),
        scoreExact: scorePrediction('6-10', 8),
        scoreAdj: scorePrediction('6-10', 12),
        scoreMiss: scorePrediction('0-5', 14),
        chipNbW: ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: 'noball', isWicket: true, totalRuns: 1 }),
        chipWd2: ballChipLabel({ runsOffBat: 0, extraRuns: 2, extraType: 'wide', isWicket: false, totalRuns: 2 }),
        scorecard: body.balls ? computeInningsScorecard(1, 'IND', 'AUS', body.balls) : null,
      });
    }
    if (url.pathname === '/__test/provider') {
      const raw = { apikey: 'SUPER_SECRET', status: 'success', data: [{ id: 'm1' }] };
      const sanitized = stripProviderApiKey(raw);
      const prov = new CricketDataOrgProvider({ ...env, CRICKETDATA_API_KEY: 'test-key-xyz' });
      const bbbSkippedUndefined = await prov.getMatchCommentary('unknown-match-id', 0);
      prov.setMatchBbbEnabled('disabled-match', false);
      const bbbSkippedFalse = await prov.getMatchCommentary('disabled-match', 0);
      return Response.json({
        hasApiKeyAfterStrip: 'apikey' in sanitized,
        overs14_2: oversDecimalToLegalBalls('14.2'),
        overs14_6: oversDecimalToLegalBalls('14.6'),
        oversNull: oversDecimalToLegalBalls(null),
        shortFallback: deriveTeamShortName('Royal Challengers Bengaluru', undefined),
        shortExplicit: deriveTeamShortName('India', 'ind'),
        innLabel: normalizeInningsLabel('uzbekistan Inning 1', 'Uzbekistan', 'Thailand', 0),
        statusPreStart: normalizeMatchStatus({ statusText: 'Match starts at 14:00 GMT', matchStarted: true, matchEnded: false }),
        statusAbandoned: normalizeMatchStatus({ statusText: 'Match abandoned due to rain', matchStarted: true }),
        statusCancelled: normalizeMatchStatus({ statusText: 'Match cancelled' }),
        statusPostponed: normalizeMatchStatus({ statusText: 'Match postponed' }),
        utcParsed: parseProviderUtcTimestamp('2026-12-27T03:30:00'),
        normalized: normalizeCricketDataMatch({
          id: 'cd-100',
          name: 'India vs England, 1st T20I, Bilateral Series 2026',
          matchType: 't20',
          status: 'Match not started',
          dateTimeGMT: '2026-12-28T14:00:00',
          venue: 'Wankhede',
          teams: ['India', 'England'],
          teamInfo: [{ name: 'India', shortname: 'IND' }, { name: 'England', shortname: 'ENG' }],
          bbbEnabled: false,
          matchStarted: true,
          matchEnded: false,
        }),
        bbbSkippedUndefinedLen: bbbSkippedUndefined.length,
        bbbSkippedFalseLen: bbbSkippedFalse.length,
      });
    }
    if (url.pathname === '/__test/password-check') {
      const h = await hashPasswordPbkdf2('StrongPass!1');
      const ok = await verifyPasswordWithMigration('StrongPass!1', h);
      const bad = await verifyPasswordWithMigration('WrongPass!1', h);
      const legacy = await verifyPasswordWithMigration('LegacyPass!9', '$2b$12$legacytestvalidhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', { allowLegacyBcrypt: true });
      const legacyBlocked = await verifyPasswordWithMigration('LegacyPass!9', '$2b$12$legacytestvalidhashxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', { allowLegacyBcrypt: false });
      return Response.json({ hashScheme: h.startsWith('$pbkdf2-sha256$') ? 'pbkdf2-sha256' : 'other', ok, bad, legacy, legacyBlocked });
    }
    if (url.pathname === '/__test/queue') {
      const body = await request.json();
      const fakeMsgs = body.messages.map((m) => ({
        body: m.body,
        attempts: m.attempts ?? 1,
        ack() { this._status = 'acked'; },
        retry() { this._status = 'retried'; },
      }));
      const res = await handleQueueBatch({ queue: body.queue, messages: fakeMsgs }, env);
      return Response.json({ res, statuses: fakeMsgs.map((m) => m._status) });
    }
    if (url.pathname === '/__test/cron') {
      const body = await request.json().catch(() => ({}));
      const res = await handleScheduledCron({ ...env, CRICKET_SYNC_ENABLED: body.enabled ?? 'false' });
      return Response.json(res);
    }
    if (url.pathname === '/__test/sync-mock') {
      const fakeProvider = {
        name: 'cricketdata',
        isConfigured: () => true,
        getStatus: () => ({ name: 'cricketdata', configured: true }),
        getSeries: async () => [],
        getSeriesStandings: async () => [],
        getMatchCommentary: async () => [],
        getLiveMatches: async () => [{
          providerId: 'sync-live-1',
          title: 'India vs Pakistan, Asia Cup',
          seriesProviderId: 'ser-asia',
          seriesName: 'Asia Cup 2026',
          category: 'international',
          venue: 'Dubai',
          format: 'T20',
          oversLimit: 20,
          status: 'live',
          statusText: 'India 120/2 (14.2)',
          teamA: { providerId: 'ind', name: 'India', shortName: 'IND', isInternational: true },
          teamB: { providerId: 'pak', name: 'Pakistan', shortName: 'PAK', isInternational: true },
          bbbEnabled: false,
          scoreSummary: [{ inningLabel: 'India Innings 1', runs: 120, wickets: 2, overs: 14.2, legalBalls: 86 }],
        }],
        getFixtures: async () => [{
          providerId: 'sync-up-1',
          title: 'Australia vs England, 2nd ODI',
          seriesProviderId: 'ser-ashes',
          seriesName: 'Ashes ODI 2026',
          category: 'international',
          venue: 'MCG',
          format: 'ODI',
          oversLimit: 50,
          status: 'upcoming',
          statusText: 'Match not started',
          scheduledAt: '2026-12-30T03:30:00.000Z',
          teamA: { providerId: 'aus', name: 'Australia', shortName: 'AUS', isInternational: true },
          teamB: { providerId: 'eng', name: 'England', shortName: 'ENG', isInternational: true },
        }],
      };
      const out = await syncDiscoveryMatches(env, fakeProvider);
      return Response.json(out);
    }
    return worker.fetch(request, env, ctx);
  },
  scheduled: worker.scheduled,
  queue: worker.queue,
};
`;

async function applyMigrationsAndSeed(instance) {
  const db = await instance.getD1Database('DB');
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const stripped = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
    for (const stmt of stripped.split(';').map((s) => s.trim()).filter(Boolean)) {
      await db.prepare(stmt).run();
    }
  }

  const now = new Date().toISOString();
  // Seed demo match, admin user (PBKDF2 via test harness below), series, teams, players, standings
  await db.prepare(
    `INSERT OR IGNORE INTO series (id, name, short_name, category, format, status, is_popular, is_demo, provider_name, provider_id, created_at, updated_at)
     VALUES ('series-int-1', 'Border-Gavaskar T20 Series', 'BGT T20', 'international', 'T20', 'live', 1, 0, 'admin', 'bgt-t20', ?, ?)`
  ).bind(now, now).run();

  await db.prepare(
    `INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at)
     VALUES ('team-ind', 'India', 'IND', 'IN', 'India', 1, 'admin', 'ind', ?, ?)`
  ).bind(now, now).run();
  await db.prepare(
    `INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at)
     VALUES ('team-aus', 'Australia', 'AUS', 'AU', 'Australia', 1, 'admin', 'aus', ?, ?)`
  ).bind(now, now).run();

  await db.prepare(
    `INSERT OR IGNORE INTO players (id, name, role, batting_style, bowling_style, team_id, provider_name, provider_id, created_at, updated_at)
     VALUES ('pl-kohli', 'V. Kohli', 'batter', 'Right-hand bat', 'Right-arm medium', 'team-ind', 'admin', 'vk', ?, ?)`
  ).bind(now, now).run();

  await db.prepare(
    `INSERT OR IGNORE INTO standings (id, series_id, team_id, group_name, played, won, lost, tied, no_result, points, net_run_rate, position, updated_at)
     VALUES ('st-ind', 'series-int-1', 'team-ind', 'Main', 2, 2, 0, 0, 0, 4, 1.25, 1, ?)`
  ).bind(now).run();

  await db.prepare(
    `INSERT OR IGNORE INTO matches (
       id, title, series_id, series_name, category, venue, format, overs_limit, is_demo, status,
       team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
       toss_winner, toss_decision, current_seq, current_innings, created_at, updated_at
     ) VALUES ('demo', 'India vs Australia — Demo', 'series-int-1', 'Border-Gavaskar T20 Series', 'demo', 'MCG', 'T20', 20, 1, 'live',
       'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'India', 'bat', 0, 1, ?, ?)`
  ).bind(now, now).run();

  await db.prepare(
    `INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
     VALUES ('inn-demo-1', 'demo', 1, 'IND', 'AUS', 'active', ?)`
  ).bind(now).run();
}

async function reqJson(pathAndQuery, { method = 'GET', body, token, origin, headers = {} } = {}) {
  const res = await mf.dispatchFetch(`https://api.krikbuzz.live${pathAndQuery}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(origin ? { Origin: origin } : {}),
      ...headers,
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, data: json };
}

function createCollector(ws) {
  const messages = [];
  const waiters = [];
  ws.addEventListener('message', (evt) => {
    const parsed = JSON.parse(typeof evt.data === 'string' ? evt.data : new TextDecoder().decode(evt.data));
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].predicate(parsed, messages)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.timer);
        w.resolve(parsed);
      }
    }
  });
  ws.accept();
  return {
    messages,
    waitFor(predicate, timeoutMs = 2000, label = 'event') {
      const existing = messages.find((m) => predicate(m, messages));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for ${label}; got: ${JSON.stringify(messages)}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
  };
}

let fanToken = '';
let adminToken = '';
let createdMatchId = '';

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-d-'));
  const entryPath = path.join(tmpDir, 'harness.ts');
  bundlePath = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(entryPath, TEST_HARNESS_SOURCE, 'utf8');

  await build({
    entryPoints: [entryPath],
    outfile: bundlePath,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers'],
  });

  mf = new Miniflare({
    ...convertV4MiniflareOptions({
      rootPath: tmpDir,
      modules: true,
      scriptPath: bundlePath,
      compatibilityDate: '2026-03-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'stage-d-d1' },
      durableObjects: {
        MATCH_ROOM: { className: 'MatchRoomDO', useSQLite: true },
        COORDINATOR: { className: 'CoordinatorDO', useSQLite: true },
      },
      bindings: {
        ENVIRONMENT: 'production',
        REQUIRE_PRODUCTION_SECRETS: 'true',
        CORS_ORIGIN: ALLOWED_ORIGIN,
        DEMO_MATCH_ID: 'demo',
        JWT_EXPIRES_IN: '24h',
        JWT_SECRET,
        ADMIN_PASSWORD: 'TestAdminPassword!9',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_ENABLED: 'true',
        GEMINI_TIMEOUT_MS: '15000',
        GEMINI_MAX_OUTPUT_TOKENS: '1024',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'true',
        GEMINI_RPM_BUDGET: '12',
        GEMINI_BACKGROUND_RPM_RESERVE: '4',
        GEMINI_MAX_CONCURRENCY: '3',
        CRICKET_DATA_PROVIDER: 'none',
        CRICKET_DATA_BASE_URL: 'https://api.cricapi.com/v1',
        CRICKETDATA_DAILY_HARD_LIMIT: '80',
        CRICKET_SYNC_ENABLED: 'false',
        ALLOW_LEGACY_BCRYPT_VERIFY: 'false',
      },
    }),
    resourcePersistencePath: path.join(tmpDir, 'persist'),
  });

  await mf.ready;
  await applyMigrationsAndSeed(mf);
});

after(async () => {
  if (mf) await mf.dispose();
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Health, readiness, CORS, security headers, malformed JSON, oversized body, and /internal blocking', async () => {
  const h = await reqJson('/api/health');
  assert.equal(h.status, 200);
  assert.deepEqual(h.data, { status: 'ok' });
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(h.headers.get('x-frame-options'), 'DENY');

  const r = await reqJson('/api/health/ready');
  assert.equal(r.status, 200);
  assert.equal(r.data.db, 'connected');
  assert.equal(r.data.eventBusMode, 'durable-object');

  const blockedInternal = await reqJson('/internal/state');
  assert.equal(blockedInternal.status, 404);

  const notFound = await reqJson('/api/nonexistent');
  assert.equal(notFound.status, 404);

  const allowedCors = await reqJson('/api/health', { origin: ALLOWED_ORIGIN });
  assert.equal(allowedCors.headers.get('access-control-allow-origin'), ALLOWED_ORIGIN);

  const badCors = await reqJson('/api/health', { origin: 'https://evil.example' });
  assert.ok(!badCors.headers.get('access-control-allow-origin'));

  const malformed = await reqJson('/api/auth/login', { method: 'POST', body: '{bad-json' });
  assert.equal(malformed.status, 400);

  // Verify oversized 1 MB + 50 B payload rejection inside real workerd without undici/loopback ECONNRESET race
  // Covers both explicit Content-Length AND chunked/unlabelled streaming bodies
  const oversized = await reqJson('/__test/oversized-body');
  assert.equal(oversized.status, 200);
  assert.equal(oversized.data.withHeaderStatus, 413);
  assert.equal(oversized.data.withHeaderBody.error, 'Request payload too large');
  assert.equal(oversized.data.streamedStatus, 413);
  assert.equal(oversized.data.streamedBody.error, 'Request payload too large');
  assert.equal(oversized.data.streamCancelledEarly, true);
});

test('Auth lifecycle: PBKDF2 signup (role ignored), duplicate 409, login, /me, logout revocation, and legacy bcrypt migration check', async () => {
  // Password migration utility verification
  const pwCheck = await reqJson('/__test/password-check');
  assert.equal(pwCheck.data.hashScheme, 'pbkdf2-sha256');
  assert.equal(pwCheck.data.ok.valid, true);
  assert.equal(pwCheck.data.bad.valid, false);
  assert.equal(pwCheck.data.legacy.valid, true);
  assert.equal(pwCheck.data.legacy.needsRehash, true);
  assert.equal(pwCheck.data.legacyBlocked.legacyUnsupported, true);

  // Signup enforces role=fan even if client passes role=admin
  const signup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Fan One', email: 'Fan@Example.com', password: 'StrongPassword!1', role: 'admin' },
  });
  assert.equal(signup.status, 201);
  assert.equal(signup.data.user.role, 'fan');
  assert.equal(signup.data.user.email, 'fan@example.com');
  assert.ok(signup.data.token);

  // Duplicate email -> 409
  const dup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Fan Dup', email: 'fan@example.com', password: 'StrongPassword!1' },
  });
  assert.equal(dup.status, 409);

  // Wrong password -> 401; unknown email -> 401
  assert.equal((await reqJson('/api/auth/login', { method: 'POST', body: { email: 'fan@example.com', password: 'wrong' } })).status, 401);
  assert.equal((await reqJson('/api/auth/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'wrong' } })).status, 401);

  // Login succeeds
  const login = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'fan@example.com', password: 'StrongPassword!1' },
  });
  assert.equal(login.status, 200);
  fanToken = login.data.token;

  // /auth/me returns user + stats
  const me = await reqJson('/api/auth/me', { token: fanToken });
  assert.equal(me.status, 200);
  assert.equal(me.data.user.email, 'fan@example.com');
  assert.equal(me.data.stats.totalPoints, 0);

  // Logout revokes token durably in D1
  const tempLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'fan@example.com', password: 'StrongPassword!1' },
  });
  const logout = await reqJson('/api/auth/logout', { method: 'POST', token: tempLogin.data.token });
  assert.equal(logout.status, 200);
  assert.equal(logout.data.loggedOut, true);
  assert.equal(logout.data.revocation, 'd1');
  assert.equal((await reqJson('/api/auth/me', { token: tempLogin.data.token })).status, 401);

  // Provision an admin account directly in D1 using PBKDF2 login flow
  const adminSignup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Match Admin', email: 'admin@krikbuzz.live', password: 'AdminPassword!1' },
  });
  assert.equal(adminSignup.status, 201);
  const db = await mf.getD1Database('DB');
  await db.prepare(`UPDATE users SET role = 'admin' WHERE email = 'admin@krikbuzz.live'`).run();
  const adminLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@krikbuzz.live', password: 'AdminPassword!1' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.role, 'admin');
  adminToken = adminLogin.data.token;
});

test('RBAC blocks fan on all admin endpoints and allows admin fixture lifecycle', async () => {
  // Fan denied (403)
  assert.equal((await reqJson('/api/admin/overview', { token: fanToken })).status, 403);
  assert.equal((await reqJson('/api/admin/ai', { token: fanToken })).status, 403);
  assert.equal((await reqJson('/api/admin/provider', { token: fanToken })).status, 403);
  assert.equal((await reqJson('/api/providers/status', { token: fanToken })).status, 403);
  assert.equal((await reqJson('/api/matches/demo/simulate', { method: 'POST', token: fanToken, body: {} })).status, 403);

  // Admin creates upcoming 2-over match
  const created = await reqJson('/api/admin/matches', {
    method: 'POST',
    token: adminToken,
    body: {
      teamAName: 'India',
      teamAShort: 'IND',
      teamBName: 'Australia',
      teamBShort: 'AUS',
      venue: 'Wankhede',
      seriesName: 'Border-Gavaskar T20 Series',
      category: 'international',
      format: 'T20',
      oversLimit: 2,
      scheduledAt: '2026-12-29T14:00:00Z',
    },
  });
  assert.equal(created.status, 201);
  createdMatchId = created.data.match.id;
  assert.equal(created.data.match.status, 'upcoming');

  // Verify public discovery excludes demo by includeDemo=false
  const publicMatches = await reqJson('/api/matches?includeDemo=false');
  assert.equal(publicMatches.status, 200);
  assert.equal(publicMatches.data.matches.some((m) => m.id === 'demo'), false);
  assert.equal(publicMatches.data.matches.some((m) => m.id === createdMatchId), true);

  // Connect WS BEFORE status transition & deliveries to verify live events + durable non-ball journal
  const wsResp = await mf.dispatchFetch(`https://api.krikbuzz.live/ws?matchId=${createdMatchId}&since=0`, {
    headers: { Upgrade: 'websocket' },
  });
  assert.equal(wsResp.status, 101);
  const liveCol = createCollector(wsResp.webSocket);
  await liveCol.waitFor((m) => m.type === 'connected', 2000, 'connected');

  // Transition upcoming -> live
  const started = await reqJson(`/api/admin/matches/${createdMatchId}/status`, {
    method: 'PATCH',
    token: adminToken,
    body: { status: 'live', battingFirstShort: 'IND', tossWinner: 'IND', tossDecision: 'bat' },
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.match.status, 'live');
  await liveCol.waitFor((m) => m.type === 'match_status' && m.data.status === 'live', 2000, 'match_status live');

  // Submit prediction BEFORE Over 1 starts (allowed!)
  const pred = await reqJson(`/api/matches/${createdMatchId}/predictions`, {
    method: 'POST',
    token: fanToken,
    body: { innings: 1, over: 1, bucket: '11+' },
  });
  assert.equal(pred.status, 201);

  // Duplicate prediction -> 409
  const dupPred = await reqJson(`/api/matches/${createdMatchId}/predictions`, {
    method: 'POST',
    token: fanToken,
    body: { innings: 1, over: 1, bucket: '0-5' },
  });
  assert.equal(dupPred.status, 409);

  // Score complete Over 1 with extras + wicket + boundary (tests cricket engine & WS + predictions)
  const deliveries = [
    { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: 4, extraType: 'none', extraRuns: 0, isWicket: false },
    { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: 0, extraType: 'wide', extraRuns: 1, isWicket: false },
    { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: 2, extraType: 'noball', extraRuns: 1, isWicket: false },
    { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: 6, extraType: 'none', extraRuns: 0, isWicket: false },
    { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: 1, extraType: 'none', extraRuns: 0, isWicket: false },
    { striker: 'R. Sharma', nonStriker: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extraType: 'bye', extraRuns: 1, isWicket: false },
    { striker: 'R. Sharma', nonStriker: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extraType: 'legbye', extraRuns: 1, isWicket: false },
    { striker: 'R. Sharma', nonStriker: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 0, extraType: 'none', extraRuns: 0, isWicket: true, wicketType: 'bowled' },
  ];

  // Expected Over 1 total: 4 + 1(Wd) + 3(Nb+2) + 6 + 1 + 1(B) + 1(Lb) + 0(W) = 17 runs, 1 wicket, 6 legal balls!
  for (let i = 0; i < deliveries.length; i++) {
    const res = await reqJson(`/api/admin/matches/${createdMatchId}/deliveries`, {
      method: 'POST',
      token: adminToken,
      body: { ...deliveries[i], expectedSeq: i },
    });
    assert.equal(res.status, 201);
  }

  // Wait for prediction_scored broadcast after Over 1 completion
  await liveCol.waitFor((m) => m.type === 'prediction_scored' && m.over === 1, 2000, 'prediction_scored');

  // Verify prediction scored exact hit (17 runs -> '11+' -> 10 points!)
  const myPreds = await reqJson(`/api/matches/${createdMatchId}/predictions/me`, { token: fanToken });
  assert.equal(myPreds.status, 200);
  assert.equal(myPreds.data.totalPoints, 10);

  const lb = await reqJson(`/api/matches/${createdMatchId}/leaderboard`);
  assert.equal(lb.status, 200);
  assert.equal(lb.data.leaderboard[0].points, 10);
  assert.equal(lb.data.leaderboard[0].exactHits, 1);

  const predStatus = await reqJson(`/api/matches/${createdMatchId}/predictions/status`);
  assert.equal(predStatus.data.overStatus.currentOver, 2);

  // Stale expectedSeq -> 409
  const stale = await reqJson(`/api/admin/matches/${createdMatchId}/deliveries`, {
    method: 'POST',
    token: adminToken,
    body: { striker: 'R. Pant', nonStriker: 'V. Kohli', bowler: 'P. Cummins', runsOffBat: 0, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: 0 },
  });
  assert.equal(stale.status, 409);

  // Predicting already-started Over 1 -> 409
  const locked = await reqJson(`/api/matches/${createdMatchId}/predictions`, {
    method: 'POST',
    token: adminToken,
    body: { innings: 1, over: 1, bucket: '6-10' },
  });
  assert.equal(locked.status, 409);

  // Verify match detail scorecard math
  const detail = await reqJson(`/api/matches/${createdMatchId}`);
  assert.equal(detail.status, 200);
  const sc = detail.data.match.scorecards[0];
  assert.equal(sc.totalRuns, 17);
  assert.equal(sc.wickets, 1);
  assert.equal(sc.legalBalls, 6);
  assert.equal(sc.overs, '1.0');
  assert.equal(sc.extras.total, 4);
  assert.equal(sc.extras.wides, 1);
  assert.equal(sc.extras.noBalls, 1);
  assert.equal(sc.extras.byes, 1);
  assert.equal(sc.extras.legByes, 1);

  // Verify /balls?since=5 returns 6,7,8
  const ballsSince = await reqJson(`/api/matches/${createdMatchId}/balls?since=5`);
  assert.deepEqual(ballsSince.data.balls.map((b) => b.seq), [6, 7, 8]);

  // Admin simulate endpoint on demo match
  const sim = await reqJson('/api/matches/demo/simulate', {
    method: 'POST',
    token: adminToken,
    body: { count: 2 },
  });
  assert.equal(sim.status, 201);
  assert.equal(sim.data.simulated, 2);

  // Admin telemetry & series/teams/provider endpoints
  assert.equal((await reqJson('/api/admin/overview', { token: adminToken })).status, 200);
  assert.equal((await reqJson('/api/admin/ai', { token: adminToken })).status, 200);
  assert.equal((await reqJson('/api/admin/provider', { token: adminToken })).status, 200);
  assert.equal((await reqJson('/api/providers/status', { token: adminToken })).status, 200);
  assert.equal((await reqJson('/api/admin/provider/sync', { method: 'POST', token: adminToken, body: {} })).status, 400); // unconfigured provider
  assert.equal((await reqJson('/api/series')).status, 200);
  assert.equal((await reqJson('/api/series/series-int-1')).status, 200);
  assert.equal((await reqJson('/api/series/series-int-1/standings')).status, 200);
  assert.equal((await reqJson('/api/teams')).status, 200);

  // Send a chat message & verify durable non-ball replay via ?sinceEventId=0
  const chatOk = await reqJson(`/api/matches/${createdMatchId}/chat`, {
    method: 'POST',
    token: fanToken,
    body: { content: 'What a cracking over by Starc!' },
  });
  assert.equal(chatOk.status, 201);
  await liveCol.waitFor((m) => m.type === 'chat' && m.data.content.includes('cracking'), 2000, 'live chat');
  wsResp.webSocket.close(1000, 'done');

  // Reconnect with since=6 & sinceEventId=0 -> replays balls 7,8 AND durable match_status/prediction_scored/chat!
  const replayWs = await mf.dispatchFetch(
    `https://api.krikbuzz.live/ws?matchId=${createdMatchId}&since=6&sinceEventId=0`,
    { headers: { Upgrade: 'websocket' } }
  );
  const rc = createCollector(replayWs.webSocket);
  await rc.waitFor((m) => m.type === 'chat', 2000, 'replayed chat');
  assert.deepEqual(rc.messages.filter((m) => m.type === 'ball').map((m) => m.seq), [7, 8]);
  assert.ok(rc.messages.some((m) => m.type === 'match_status'));
  assert.ok(rc.messages.some((m) => m.type === 'prediction_scored'));
  replayWs.webSocket.close(1000, 'done');
});

test('Chat moderation blocks XSS/abuse (422), excludes blocked from GET /chat, and rate limits (429)', async () => {
  const xss = await reqJson(`/api/matches/${createdMatchId}/chat`, {
    method: 'POST',
    token: fanToken,
    body: { content: '<script>alert(1)</script>' },
  });
  assert.equal(xss.status, 422);
  assert.equal(xss.data.blocked, true);

  const abuse = await reqJson(`/api/matches/${createdMatchId}/chat`, {
    method: 'POST',
    token: fanToken,
    body: { content: 'you are a fucking idiot' },
  });
  assert.equal(abuse.status, 422);

  const chatList = await reqJson(`/api/matches/${createdMatchId}/chat`);
  assert.equal(chatList.status, 200);
  assert.equal(chatList.data.messages.some((m) => m.content.includes('<script>')), false);
  assert.equal(chatList.data.messages.some((m) => m.content.includes('fucking')), false);

  // Trigger 5/10s rate limit (3 already sent by fanToken above; send 3 more -> 6th hits 429)
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const r = await reqJson(`/api/matches/${createdMatchId}/chat`, {
      method: 'POST',
      token: fanToken,
      body: { content: `Cheer #${i}` },
    });
    statuses.push(r.status);
  }
  assert.ok(statuses.includes(429), `Expected 429 in ${JSON.stringify(statuses)}`);
});

test('Ask Match, AI status, conversation ownership isolation, /ai/chat (503 unconfigured), and /ai/chat/stream SSE', async () => {
  const ask = await reqJson(`/api/matches/${createdMatchId}/ask`, {
    method: 'POST',
    body: { question: 'What is the current score?' },
  });
  assert.equal(ask.status, 200);
  assert.equal(ask.data.grounded, true);
  assert.match(ask.data.answer, /17\/1/);

  const status = await reqJson('/api/ai/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.configured, false);

  // Conversations CRUD + owner isolation
  const conv = await reqJson('/api/ai/conversations', {
    method: 'POST',
    token: fanToken,
    body: { title: 'Fan private chat' },
  });
  assert.equal(conv.status, 201);
  const convId = conv.data.conversation.id;

  const listFan = await reqJson('/api/ai/conversations', { token: fanToken });
  assert.equal(listFan.data.conversations.length, 1);

  // Admin CANNOT read or delete fan's conversation (404)
  assert.equal((await reqJson(`/api/ai/conversations/${convId}`, { token: adminToken })).status, 404);
  assert.equal((await reqJson(`/api/ai/conversations/${convId}`, { method: 'DELETE', token: adminToken })).status, 404);

  // Unconfigured Gemini returns 503 on JSON chat and emits SSE error event on stream
  const chatRes = await reqJson('/api/ai/chat', {
    method: 'POST',
    token: fanToken,
    body: { message: 'Explain LBW rule', conversationId: convId },
  });
  assert.equal(chatRes.status, 503);

  const streamRes = await mf.dispatchFetch('https://api.krikbuzz.live/api/ai/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ message: 'Explain Powerplay', conversationId: convId }),
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const sseText = await streamRes.text();
  assert.match(sseText, /event: meta/);
  assert.match(sseText, /event: error/);

  // Fan can fetch & delete own conversation
  assert.equal((await reqJson(`/api/ai/conversations/${convId}`, { token: fanToken })).status, 200);
  assert.equal((await reqJson(`/api/ai/conversations/${convId}`, { method: 'DELETE', token: fanToken })).status, 200);
});

test('All 13 read-only cricket AI retrieval tools execute accurately against real D1', async () => {
  const cases = [
    ['searchMatches', { status: 'live' }],
    ['getMatchDetails', { matchId: createdMatchId }],
    ['getLiveScore', { matchId: createdMatchId }],
    ['getMatchScorecard', { matchId: createdMatchId, inningsNumber: 1 }],
    ['getPlayerProfile', { playerName: 'Kohli' }],
    ['getPlayerCareerStats', { playerName: 'Kohli', format: 'T20' }],
    ['comparePlayers', { playerA: 'Kohli', playerB: 'Sharma', format: 'T20' }],
    ['getSeriesDetails', { seriesId: 'series-int-1' }],
    ['getTournamentStandings', { seriesId: 'series-int-1' }],
    ['getTopRunScorers', { matchId: createdMatchId, limit: 5 }],
    ['getTopWicketTakers', { matchId: createdMatchId, limit: 5 }],
    ['getTeamStatistics', { team: 'IND' }],
    ['getRecentCommentary', { matchId: createdMatchId, limit: 5 }],
  ];

  for (const [tool, args] of cases) {
    const res = await reqJson('/__test/tools', {
      method: 'POST',
      body: { tool, args, ctx: { activeMatchId: createdMatchId } },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.toolCount, 13);
    assert.equal(res.data.result.tool, tool);
    assert.equal(res.data.result.error, undefined, `Tool ${tool} failed: ${res.data.result.error}`);
  }

  // Spot-check exact stats returned by getTopRunScorers & getTopWicketTakers
  const topRuns = await reqJson('/__test/tools', {
    method: 'POST',
    body: { tool: 'getTopRunScorers', args: { matchId: createdMatchId } },
  });
  assert.equal(topRuns.data.result.data.leaders[0].name, 'V. Kohli');
  assert.equal(topRuns.data.result.data.leaders[0].runs, 13);

  const topWkts = await reqJson('/__test/tools', {
    method: 'POST',
    body: { tool: 'getTopWicketTakers', args: { matchId: createdMatchId } },
  });
  assert.equal(topWkts.data.result.data.leaders[0].name, 'M. Starc');
  assert.equal(topWkts.data.result.data.leaders[0].wickets, 1);
});

test('Cricket engine, CricketData provider, sync, Cron Trigger, and Queue/DLQ behave identically to original backend', async () => {
  const eng = await reqJson('/__test/engine', { method: 'POST', body: {} });
  assert.equal(eng.data.overs, '14.2');
  assert.equal(eng.data.legalWide, false);
  assert.equal(eng.data.legalNoball, false);
  assert.equal(eng.data.legalBye, true);
  assert.equal(eng.data.legalLegbye, true);
  assert.deepEqual(eng.data.slot, { overNumber: 1, ballInOver: 6, legalBallsAfter: 6 });
  assert.deepEqual(eng.data.slotWide, { overNumber: 1, ballInOver: 6, legalBallsAfter: 5 });
  assert.equal(eng.data.rr, 9);
  assert.equal(eng.data.rrr, 6);
  assert.equal(eng.data.scoreExact.points, 10);
  assert.equal(eng.data.scoreAdj.points, 3);
  assert.equal(eng.data.scoreMiss.points, 0);
  assert.equal(eng.data.chipNbW, 'NB+W');
  assert.equal(eng.data.chipWd2, '2Wd');

  const prov = await reqJson('/__test/provider');
  assert.equal(prov.data.hasApiKeyAfterStrip, false);
  assert.equal(prov.data.overs14_2, 86);
  assert.equal(prov.data.overs14_6, null);
  assert.equal(prov.data.oversNull, null);
  assert.equal(prov.data.shortFallback, 'RCB');
  assert.equal(prov.data.shortExplicit, 'IND');
  assert.equal(prov.data.innLabel, 'Uzbekistan Innings 1');
  assert.equal(prov.data.statusPreStart, 'upcoming');
  assert.equal(prov.data.statusAbandoned, 'abandoned');
  assert.equal(prov.data.statusCancelled, 'cancelled');
  assert.equal(prov.data.statusPostponed, 'postponed');
  assert.equal(prov.data.utcParsed, '2026-12-27T03:30:00.000Z');
  assert.equal(prov.data.normalized.status, 'upcoming');
  assert.equal(prov.data.bbbSkippedUndefinedLen, 0);
  assert.equal(prov.data.bbbSkippedFalseLen, 0);

  // Sync discovery upserts live & upcoming matches idempotently without touching demo
  const sync1 = await reqJson('/__test/sync-mock', { method: 'POST', body: {} });
  assert.equal(sync1.data.status, 'ok');
  assert.equal(sync1.data.processed, 2);
  const sync2 = await reqJson('/__test/sync-mock', { method: 'POST', body: {} });
  assert.equal(sync2.data.processed, 2);

  // Cron disabled when CRICKET_SYNC_ENABLED=false
  const cronOff = await reqJson('/__test/cron', { method: 'POST', body: { enabled: 'false' } });
  assert.equal(cronOff.data.status, 'skipped');

  // Queue consumer: idempotent commentary job + DLQ logging
  const qRes = await reqJson('/__test/queue', {
    method: 'POST',
    body: {
      queue: 'krikbuzz-jobs-dlq',
      messages: [{ body: { type: 'ai_commentary', matchId: 'demo', ballId: 'missing' }, attempts: 3 }],
    },
  });
  assert.equal(qRes.data.res.dlqLogged, 1);
  assert.deepEqual(qRes.data.statuses, ['acked']);
});
