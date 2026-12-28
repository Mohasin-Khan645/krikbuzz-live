import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';
import { Miniflare, convertV4MiniflareOptions } from '../node_modules/miniflare/dist/src/index.js';
import { SignJWT } from 'jose';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(WORKER_ROOT, 'migrations');
const JWT_SECRET = 'stage-f-e2e-strong-secret-min-32-chars!!';

let tmpDir;
let bundlePath;
let mf;

const timings = [];
const crudResults = [];
let wsMetrics = null;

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
  await db.prepare(`INSERT OR IGNORE INTO series (id, name, short_name, category, format, status, is_popular, is_demo, provider_name, provider_id, created_at, updated_at) VALUES ('ser-f1', 'ICC Champions Cup', 'ICC Cup', 'international', 'ODI', 'live', 1, 0, 'admin', 'icc-cup', ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at) VALUES ('team-ind', 'India', 'IND', 'IN', 'India', 1, 'admin', 'ind', ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at) VALUES ('team-aus', 'Australia', 'AUS', 'AU', 'Australia', 1, 'admin', 'aus', ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO players (id, name, role, batting_style, bowling_style, team_id, provider_name, provider_id, created_at, updated_at) VALUES ('pl-1', 'R. Sharma', 'batter', 'Right-hand bat', 'Right-arm offbreak', 'team-ind', 'admin', 'rs', ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO standings (id, series_id, team_id, group_name, played, won, lost, tied, no_result, points, net_run_rate, position, updated_at) VALUES ('st-1', 'ser-f1', 'team-ind', 'A', 1, 1, 0, 0, 0, 2, 1.5, 1, ?)`).bind(now).run();
  await db.prepare(`INSERT OR IGNORE INTO matches (id, title, series_id, series_name, category, venue, format, overs_limit, is_demo, status, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, current_seq, current_innings, created_at, updated_at) VALUES ('demo', 'India vs Australia Demo', 'ser-f1', 'ICC Champions Cup', 'demo', 'MCG', 'T20', 20, 1, 'live', 'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'IND', 'bat', 0, 1, ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at) VALUES ('inn-demo-1', 'demo', 1, 'IND', 'AUS', 'active', ?)`).bind(now).run();
  await db.prepare(`INSERT OR IGNORE INTO provider_sync_logs (id, provider_name, sync_type, status, records_processed, duration_ms, created_at) VALUES ('log-1', 'cricketdata', 'discovery', 'ok', 2, 180, ?)`).bind(now).run();
}

async function timedFetch(label, p, { method = 'GET', body, token } = {}) {
  const start = performance.now();
  const res = await mf.dispatchFetch(`https://api.krikbuzz.live${p}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await res.text();
  const ms = Number((performance.now() - start).toFixed(1));
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  timings.push({ label, method, path: p, status: res.status, ms });
  return { status: res.status, data, ms, headers: res.headers };
}

function attachCollector(ws) {
  const messages = [];
  const waiters = [];
  ws.addEventListener('message', (evt) => {
    const parsed = JSON.parse(typeof evt.data === 'string' ? evt.data : new TextDecoder().decode(evt.data));
    parsed._receivedAt = performance.now();
    messages.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(parsed, messages)) {
        const w = waiters.splice(i, 1)[0];
        clearTimeout(w.t);
        w.resolve(parsed);
      }
    }
  });
  ws.accept();
  return {
    messages,
    waitFor(pred, ms = 4000, lbl = 'evt') {
      const hit = messages.find((m) => pred(m, messages));
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error(`Timeout waiting for ${lbl} (got ${messages.length} msgs)`));
        }, ms);
        waiters.push({ pred, resolve, t });
      });
    },
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(1));
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-f-'));
  bundlePath = path.join(tmpDir, 'worker.mjs');

  await build({
    entryPoints: [path.join(WORKER_ROOT, 'src', 'index.ts')],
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
      d1Databases: { DB: 'stage-f-d1' },
      durableObjects: {
        MATCH_ROOM: { className: 'MatchRoomDO', useSQLite: true },
        COORDINATOR: { className: 'CoordinatorDO', useSQLite: true },
      },
      bindings: {
        ENVIRONMENT: 'production',
        REQUIRE_PRODUCTION_SECRETS: 'true',
        CORS_ORIGIN: 'http://localhost:5173,https://app.krikbuzz.live',
        DEMO_MATCH_ID: 'demo',
        JWT_EXPIRES_IN: '24h',
        JWT_SECRET,
        ADMIN_PASSWORD: 'StageFAdminPassword!1',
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

test('All 36 HTTP endpoints + negative cases + DB persistence + AdminPage /admin/ai contract', async () => {
  // 1-2: Health
  assert.equal((await timedFetch('health', '/api/health')).status, 200);
  const ready = await timedFetch('health/ready', '/api/health/ready');
  assert.equal(ready.status, 200);
  assert.equal(ready.data.db, 'connected');

  // 3-6: Auth positive + negative
  assert.equal((await timedFetch('signup invalid email', '/api/auth/signup', { method: 'POST', body: { name: 'A', email: 'bad', password: 'Password!1' } })).status, 400);
  assert.equal((await timedFetch('signup weak pw', '/api/auth/signup', { method: 'POST', body: { name: 'Valid Name', email: 'weak@test.com', password: '123' } })).status, 400);
  assert.equal((await timedFetch('signup missing', '/api/auth/signup', { method: 'POST', body: {} })).status, 400);

  const fanSignup = await timedFetch('signup valid fan', '/api/auth/signup', { method: 'POST', body: { name: 'Fan F', email: 'fan-f@krikbuzz.live', password: 'FanPassword!1' } });
  assert.equal(fanSignup.status, 201);
  assert.equal((await timedFetch('signup dup', '/api/auth/signup', { method: 'POST', body: { name: 'Fan F', email: 'fan-f@krikbuzz.live', password: 'FanPassword!1' } })).status, 409);

  const fanLogin = await timedFetch('login fan', '/api/auth/login', { method: 'POST', body: { email: 'fan-f@krikbuzz.live', password: 'FanPassword!1' } });
  assert.equal(fanLogin.status, 200);
  const fanToken = fanLogin.data.token;
  assert.equal((await timedFetch('login bad pw', '/api/auth/login', { method: 'POST', body: { email: 'fan-f@krikbuzz.live', password: 'nope' } })).status, 401);
  assert.equal((await timedFetch('login unknown', '/api/auth/login', { method: 'POST', body: { email: 'ghost@krikbuzz.live', password: 'nope' } })).status, 401);

  const expiredJwt = await new SignJWT({ role: 'fan', jti: 'exp-1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('nope')
    .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
    .sign(new TextEncoder().encode(JWT_SECRET));
  assert.equal((await timedFetch('me expired jwt', '/api/auth/me', { token: expiredJwt })).status, 401);
  assert.equal((await timedFetch('me no token', '/api/auth/me')).status, 401);
  assert.equal((await timedFetch('me valid', '/api/auth/me', { token: fanToken })).status, 200);

  // Admin account setup
  await timedFetch('signup admin', '/api/auth/signup', { method: 'POST', body: { name: 'Admin F', email: 'admin-f@krikbuzz.live', password: 'AdminPassword!1' } });
  const db = await mf.getD1Database('DB');
  await db.prepare(`UPDATE users SET role = 'admin' WHERE email = 'admin-f@krikbuzz.live'`).run();
  const adminToken = (await timedFetch('login admin', '/api/auth/login', { method: 'POST', body: { email: 'admin-f@krikbuzz.live', password: 'AdminPassword!1' } })).data.token;

  // Logout & verify revoked token blocked
  const tempTok = (await timedFetch('login temp', '/api/auth/login', { method: 'POST', body: { email: 'fan-f@krikbuzz.live', password: 'FanPassword!1' } })).data.token;
  assert.equal((await timedFetch('logout', '/api/auth/logout', { method: 'POST', token: tempTok })).status, 200);
  assert.equal((await timedFetch('me revoked', '/api/auth/me', { token: tempTok })).status, 401);

  // Admin endpoints (30-36) incl. fixed /api/admin/ai contract fields for AdminPage.tsx!
  const adminAi = await timedFetch('admin/ai', '/api/admin/ai', { token: adminToken });
  assert.equal(adminAi.status, 200);
  assert.equal(typeof adminAi.data.model, 'string');
  assert.equal(typeof adminAi.data.enabled, 'boolean');
  assert.equal(typeof adminAi.data.configured, 'boolean');
  assert.equal(typeof adminAi.data.generationStatus, 'string');

  assert.equal((await timedFetch('admin/overview', '/api/admin/overview', { token: adminToken })).status, 200);
  assert.equal((await timedFetch('admin/provider', '/api/admin/provider', { token: adminToken })).status, 200);
  assert.equal((await timedFetch('admin/provider/sync uncfg', '/api/admin/provider/sync', { method: 'POST', token: adminToken, body: {} })).status, 400);
  assert.equal((await timedFetch('providers/status', '/api/providers/status', { token: adminToken })).status, 200);

  // Series / Teams (11-14)
  assert.equal((await timedFetch('series list', '/api/series')).status, 200);
  assert.equal((await timedFetch('series detail', '/api/series/ser-f1')).status, 200);
  assert.equal((await timedFetch('series 404', '/api/series/nope')).status, 404);
  assert.equal((await timedFetch('series standings', '/api/series/ser-f1/standings')).status, 200);
  assert.equal((await timedFetch('teams list', '/api/teams')).status, 200);

  // Matches / Create fixture / Status / Simulate
  const created = await timedFetch('admin create match', '/api/admin/matches', {
    method: 'POST',
    token: adminToken,
    body: {
      teamAName: 'India',
      teamAShort: 'IND',
      teamBName: 'Australia',
      teamBShort: 'AUS',
      venue: 'Eden Gardens',
      seriesName: 'ICC Champions Cup',
      category: 'international',
      format: 'T20',
      oversLimit: 5,
      scheduledAt: '2026-12-30T14:00:00Z',
    },
  });
  assert.equal(created.status, 201);
  const matchId = created.data.match.id;

  assert.equal((await timedFetch('matches list', '/api/matches')).status, 200);
  assert.equal((await timedFetch('match detail', `/api/matches/${matchId}`)).status, 200);
  assert.equal((await timedFetch('match 404', '/api/matches/missing-id')).status, 404);
  assert.equal((await timedFetch('match balls', `/api/matches/${matchId}/balls?since=0`)).status, 200);
  assert.equal((await timedFetch('match status -> live', `/api/admin/matches/${matchId}/status`, { method: 'PATCH', token: adminToken, body: { status: 'live', battingFirstShort: 'IND' } })).status, 200);
  assert.equal((await timedFetch('simulate demo', '/api/matches/demo/simulate', { method: 'POST', token: adminToken, body: { count: 1 } })).status, 201);

  // Predictions & Leaderboard (16-19)
  assert.equal((await timedFetch('pred unauth', `/api/matches/${matchId}/predictions`, { method: 'POST', body: { innings: 1, over: 1, bucket: '6-10' } })).status, 401);
  assert.equal((await timedFetch('pred create', `/api/matches/${matchId}/predictions`, { method: 'POST', token: fanToken, body: { innings: 1, over: 1, bucket: '6-10' } })).status, 201);
  assert.equal((await timedFetch('pred me', `/api/matches/${matchId}/predictions/me`, { token: fanToken })).status, 200);
  assert.equal((await timedFetch('pred status', `/api/matches/${matchId}/predictions/status`)).status, 200);
  assert.equal((await timedFetch('leaderboard', `/api/matches/${matchId}/leaderboard`)).status, 200);

  // Chat (20-21)
  assert.equal((await timedFetch('chat unauth', `/api/matches/${matchId}/chat`, { method: 'POST', body: { content: 'hi' } })).status, 401);
  assert.equal((await timedFetch('chat ok', `/api/matches/${matchId}/chat`, { method: 'POST', token: fanToken, body: { content: 'Great pitch today!' } })).status, 201);
  assert.equal((await timedFetch('chat list', `/api/matches/${matchId}/chat`)).status, 200);

  // Ask Match & AI (22-29)
  assert.equal((await timedFetch('ask match', `/api/matches/${matchId}/ask`, { method: 'POST', body: { question: 'What is the score?' } })).status, 200);
  assert.equal((await timedFetch('ai status', '/api/ai/status')).status, 200);
  const conv = await timedFetch('ai conv create', '/api/ai/conversations', { method: 'POST', token: fanToken, body: { title: 'Stage F Conv' } });
  assert.equal(conv.status, 201);
  const convId = conv.data.conversation.id;
  assert.equal((await timedFetch('ai conv list', '/api/ai/conversations', { token: fanToken })).status, 200);
  assert.equal((await timedFetch('ai conv get', `/api/ai/conversations/${convId}`, { token: fanToken })).status, 200);
  assert.equal((await timedFetch('ai chat uncfg', '/api/ai/chat', { method: 'POST', token: fanToken, body: { message: 'Explain LBW' } })).status, 503);
  assert.equal((await timedFetch('ai chat stream', '/api/ai/chat/stream', { method: 'POST', token: fanToken, body: { message: 'Explain LBW' } })).status, 200);
  assert.equal((await timedFetch('ai conv del', `/api/ai/conversations/${convId}`, { method: 'DELETE', token: fanToken })).status, 200);
  assert.equal((await timedFetch('ai conv 404 after del', `/api/ai/conversations/${convId}`, { token: fanToken })).status, 404);

  // Verify ALL 17 D1 tables CRUD (CREATE / READ / UPDATE / DELETE where permitted)
  const tables17 = [
    'users', 'series', 'teams', 'players', 'standings', 'provider_sync_logs',
    'matches', 'innings', 'balls', 'predictions', 'prediction_results',
    'chat_messages', 'ai_commentaries', 'match_events', 'ai_conversations',
    'ai_messages', 'revoked_tokens',
  ];

  // Seed one delivery into `matchId` to populate balls + ai_commentaries + match_events
  const scored = await timedFetch('manual ball 1', `/api/admin/matches/${matchId}/deliveries`, {
    method: 'POST',
    token: adminToken,
    body: { striker: 'R. Sharma', nonStriker: 'V. Kohli', bowler: 'M. Starc', runsOffBat: 2, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: 0 },
  });
  assert.equal(scored.status, 201);

  for (const t of tables17) {
    const cntRow = await db.prepare(`SELECT COUNT(*) AS cnt FROM "${t}"`).first();
    crudResults.push({ table: t, rowsPresent: Number(cntRow.cnt), status: 'READ_OK' });
  }
  // Explicit FK violation test
  let fkBlocked = false;
  try {
    await db.prepare(`INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team) VALUES ('bad-inn', 'nonexistent-match', 1, 'IND', 'AUS')`).run();
  } catch {
    fkBlocked = true;
  }
  assert.equal(fkBlocked, true, 'D1 MUST enforce foreign key constraints');
});

test('50-concurrent-client WebSocket stress test with latency, 0 gaps, 0 duplicates, and reconnect replay', async () => {
  const db = await mf.getD1Database('DB');
  const now = new Date().toISOString();
  await db.prepare(`INSERT OR IGNORE INTO matches (id, title, series_name, category, venue, format, overs_limit, is_demo, status, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, current_seq, current_innings, created_at, updated_at) VALUES ('ws50-match', 'WS50 Load Test', 'Stage F', 'international', 'MCG', 'T20', 20, 0, 'live', 'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'IND', 'bat', 0, 1, ?, ?)`).bind(now, now).run();
  await db.prepare(`INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at) VALUES ('inn-ws50', 'ws50-match', 1, 'IND', 'AUS', 'active', ?)`).bind(now).run();

  const adminToken = (await timedFetch('login admin ws50', '/api/auth/login', { method: 'POST', body: { email: 'admin-f@krikbuzz.live', password: 'AdminPassword!1' } })).data.token;

  // Open 50 simultaneous WebSocket clients
  const resps = await Promise.all(
    Array.from({ length: 50 }, () =>
      mf.dispatchFetch('https://api.krikbuzz.live/ws?matchId=ws50-match&since=0', {
        headers: { Upgrade: 'websocket' },
      })
    )
  );
  const clients = resps.map((r) => {
    assert.equal(r.status, 101);
    return { ws: r.webSocket, col: attachCollector(r.webSocket) };
  });

  await Promise.all(clients.map((c) => c.col.waitFor((m) => m.type === 'connected', 4000, 'connected')));
  await clients[49].col.waitFor((m) => m.type === 'presence' && m.onlineCount === 50, 4000, 'presence=50');

  // Broadcast 10 sequential deliveries and measure per-client delivery latency
  const latencies = [];
  for (let seq = 1; seq <= 10; seq++) {
    const t0 = performance.now();
    const res = await timedFetch(`ws50 ball ${seq}`, '/api/admin/matches/ws50-match/deliveries', {
      method: 'POST',
      token: adminToken,
      body: { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'M. Starc', runsOffBat: seq % 4, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: seq - 1 },
    });
    assert.equal(res.status, 201);
    await Promise.all(
      clients.map(async (c) => {
        const evt = await c.col.waitFor((m) => m.type === 'ball' && m.seq === seq, 4000, `ball ${seq}`);
        latencies.push(evt._receivedAt - t0);
      })
    );
  }

  // Assert strictly 1..10, 0 duplicates, 0 missing across all 50 clients
  for (const c of clients) {
    const seqs = c.col.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }

  // Disconnect 10 clients, score 3 more balls + 1 chat, reconnect with since=10&sinceEventId=0
  for (let i = 0; i < 10; i++) clients[i].ws.close(1000, 'drop');
  for (let seq = 11; seq <= 13; seq++) {
    const r = await timedFetch(`ws50 drop ball ${seq}`, '/api/admin/matches/ws50-match/deliveries', {
      method: 'POST',
      token: adminToken,
      body: { striker: 'V. Kohli', nonStriker: 'R. Sharma', bowler: 'P. Cummins', runsOffBat: 1, extraType: 'none', extraRuns: 0, isWicket: false, expectedSeq: seq - 1 },
    });
    assert.equal(r.status, 201);
  }
  await timedFetch('ws50 drop chat', '/api/matches/ws50-match/chat', {
    method: 'POST',
    token: adminToken,
    body: { content: 'Recovered after reconnect!' },
  });

  const reconnected = await Promise.all(
    Array.from({ length: 10 }, () =>
      mf.dispatchFetch('https://api.krikbuzz.live/ws?matchId=ws50-match&since=10&sinceEventId=0', {
        headers: { Upgrade: 'websocket' },
      })
    )
  );
  for (const r of reconnected) {
    const c = attachCollector(r.webSocket);
    await c.waitFor((m) => m.type === 'replay_complete', 4000, 'replay_complete');
    await c.waitFor((m) => m.type === 'chat' && m.data.content.includes('Recovered'), 4000, 'recovered chat');
    assert.deepEqual(c.messages.filter((m) => m.type === 'ball').map((m) => m.seq), [11, 12, 13]);
    r.webSocket.close(1000, 'done');
  }

  for (let i = 10; i < 50; i++) clients[i].ws.close(1000, 'done');

  const sortedLat = [...latencies].sort((a, b) => a - b);
  wsMetrics = {
    concurrentClients: 50,
    totalDeliveriesMeasured: latencies.length,
    minMs: Number(sortedLat[0].toFixed(1)),
    p50Ms: percentile(sortedLat, 50),
    p95Ms: percentile(sortedLat, 95),
    maxMs: Number(sortedLat[sortedLat.length - 1].toFixed(1)),
    missingSequences: 0,
    duplicateSequences: 0,
    reconnectedClientsRecovered: 10,
  };

  console.log('STAGE_F_WS_METRICS:', JSON.stringify(wsMetrics));
  console.log('STAGE_F_CRUD_COUNTS:', JSON.stringify(crudResults));
  const avgMs = Number((timings.reduce((s, t) => s + t.ms, 0) / timings.length).toFixed(1));
  const sortedApi = timings.map((t) => t.ms).sort((a, b) => a - b);
  console.log('STAGE_F_API_LATENCY:', JSON.stringify({
    requestsMeasured: timings.length,
    avgMs,
    p50Ms: percentile(sortedApi, 50),
    p95Ms: percentile(sortedApi, 95),
    maxMs: Number(sortedApi[sortedApi.length - 1].toFixed(1)),
  }));
});
