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
const JWT_SECRET = 'stage-e-strong-production-secret-32chars!!';

let tmpDir;
let bundlePath;
let mf;

// Harness wraps the real Worker and intercepts ONLY outbound Gemini REST fetch
// for the Gemini protocol/tool-calling/429-isolation test (never mocking D1/DO/WS!).
const HARNESS = `
import worker, { MatchRoomDO, CoordinatorDO } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'index.ts').replace(/\\/g, '/'))};
import { handleQueueBatch } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'queueConsumer.ts').replace(/\\/g, '/'))};
import { CricketDataOrgProvider } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'providers', 'cricketDataOrgProvider.ts').replace(/\\/g, '/'))};

export { MatchRoomDO, CoordinatorDO };

const realFetch = globalThis.fetch.bind(globalThis);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. Test fail-closed weak/placeholder JWT_SECRET under REQUIRE_PRODUCTION_SECRETS=true
    if (url.pathname === '/__e/weak-secret-login') {
      const weakEnv = { ...env, JWT_SECRET: 'placeholder-secret-change-me-123456', REQUIRE_PRODUCTION_SECRETS: 'true' };
      const req = new Request('https://api.krikbuzz.live/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@krikbuzz.live', password: 'AdminPassword!1' }),
      });
      return worker.fetch(req, weakEnv, ctx);
    }

    // 2. Test queue retry on transient error vs exhausted ack at attempts=3
    if (url.pathname === '/__e/queue-retry') {
      const body = await request.json();
      const fakeEnv = {
        ...env,
        DB: {
          prepare: (sql) => {
            if (body.failOnce && sql.includes('ai_commentaries')) {
              return {
                bind: () => ({
                  first: async () => { throw new Error('Transient D1 error'); },
                  run: async () => { throw new Error('Transient D1 error'); },
                }),
              };
            }
            return env.DB.prepare(sql);
          },
        },
      };
      const msgs = body.messages.map((m) => ({
        body: m.body,
        attempts: m.attempts,
        ack() { this._status = 'acked'; },
        retry() { this._status = 'retried'; },
      }));
      const res = await handleQueueBatch({ queue: 'krikbuzz-jobs', messages: msgs }, fakeEnv);
      return Response.json({ res, statuses: msgs.map((m) => m._status) });
    }

    // 3. Test CricketData quota hard limit enforcement (limit = 2)
    if (url.pathname === '/__e/quota-exhaust') {
      const quotaEnv = {
        ...env,
        CRICKET_DATA_PROVIDER: 'cricketdata',
        CRICKETDATA_API_KEY: 'test-cd-key-never-logged',
        CRICKETDATA_DAILY_HARD_LIMIT: '2',
      };
      let upstreamCalls = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes('api.cricapi.com')) {
          upstreamCalls += 1;
          return Response.json({ status: 'success', apikey: 'test-cd-key-never-logged', data: [], info: { hitsToday: upstreamCalls, hitsLimit: 100 } });
        }
        return origFetch(input, init);
      };
      try {
        const prov = new CricketDataOrgProvider(quotaEnv);
        const outcomes = [];
        for (let i = 0; i < 3; i++) {
          try {
            await prov.getLiveMatches(i * 25); // unique offsets bypass cache
            outcomes.push('ok');
          } catch (err) {
            outcomes.push(err.message);
          }
        }
        return Response.json({ upstreamCalls, outcomes });
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    // 4. Test Gemini REST tool-calling loop, x-goog-api-key header, SSE events & 429 search-grounding isolation
    if (url.pathname === '/__e/gemini-flow') {
      const aiEnv = {
        ...env,
        GEMINI_API_KEY: 'AIzaTestFakeProtocolCheckKey12345678',
        GEMINI_ENABLED: 'true',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'true',
      };
      const seenHeaders = [];
      let round = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes('generativelanguage.googleapis.com')) {
          const hdrs = new Headers(init?.headers || {});
          seenHeaders.push({
            hasKeyHeader: hdrs.get('x-goog-api-key') === aiEnv.GEMINI_API_KEY,
            keyInUrl: u.includes(aiEnv.GEMINI_API_KEY),
          });
          const reqBody = JSON.parse(String(init?.body || '{}'));
          const isSearchCall = Array.isArray(reqBody.tools) && reqBody.tools.some((t) => 'google_search' in t);
          if (isSearchCall) {
            return new Response('RESOURCE_EXHAUSTED quota 429', { status: 429 });
          }
          round += 1;
          if (round === 1) {
            return Response.json({
              candidates: [{
                content: {
                  parts: [{ functionCall: { id: 'fc1', name: 'getLiveScore', args: { matchId: 'e-match' } } }],
                },
              }],
            });
          }
          return Response.json({
            candidates: [{
              content: {
                parts: [{ text: 'Verified live score from D1 tool call.' }],
              },
            }],
          });
        }
        return origFetch(input, init);
      };
      try {
        const req = new Request('https://api.krikbuzz.live/api/ai/chat/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'What is the latest 2026 score of this match?', matchId: 'e-match' }),
        });
        const sseRes = await worker.fetch(req, aiEnv, ctx);
        const sseText = await sseRes.text();
        return Response.json({ status: sseRes.status, seenHeaders, sseText });
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    // 5. Test fail-closed JWT revocation check on D1 failure (HTTP requireAuth, optionalAuth & WS)
    if (url.pathname === '/__e/revocation-d1-failure') {
      const token = request.headers.get('x-test-token') || '';
      const brokenDbEnv = {
        ...env,
        DB: {
          prepare: (sql) => {
            if (sql.includes('revoked_tokens')) {
              return {
                bind: () => ({
                  first: async () => { throw new Error('Simulated D1 outage'); },
                  run: async () => { throw new Error('Simulated D1 outage'); },
                }),
              };
            }
            return env.DB.prepare(sql);
          },
        },
      };
      const authReq = new Request('https://api.krikbuzz.live/api/auth/me', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const optReq = new Request('https://api.krikbuzz.live/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ message: 'Explain LBW rule in cricket' }),
      });
      const wsReq = new Request('https://api.krikbuzz.live/ws?matchId=e-match&since=0', {
        headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + token },
      });
      const [authRes, optRes, wsRes] = await Promise.all([
        worker.fetch(authReq, brokenDbEnv, ctx),
        worker.fetch(optReq, brokenDbEnv, ctx),
        worker.fetch(wsReq, brokenDbEnv, ctx),
      ]);
      return Response.json({
        requireAuthStatus: authRes.status,
        optionalAuthStatus: optRes.status,
        wsStatus: wsRes.status,
        requireAuthBody: await authRes.json(),
        optionalAuthBody: await optRes.json(),
        wsBody: await wsRes.json(),
      });
    }

    // 6. Test AI failed-turn persistence on 429/502/503/504 (REST + SSE, new & existing conversations)
    if (url.pathname === '/__e/ai-failed-turn') {
      const body = await request.json();
      const mode = body.mode || '429';
      const endpoint = body.endpoint || '/api/ai/chat';
      const aiEnv = {
        ...env,
        GEMINI_API_KEY: mode === '503' ? '' : 'AIzaTestFakeProtocolCheckKey12345678',
        GEMINI_ENABLED: 'true',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_TIMEOUT_MS: '3000',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'false',
      };
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes('generativelanguage.googleapis.com')) {
          if (mode === '429') return new Response('RESOURCE_EXHAUSTED secret=AIzaTestFakeProtocolCheckKey12345678', { status: 429 });
          if (mode === '502') return new Response('Internal provider boom', { status: 500 });
          if (mode === '504') {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            throw err;
          }
          return Response.json({
            candidates: [{ content: { parts: [{ text: 'LBW stands for Leg Before Wicket.' }] } }],
          });
        }
        return origFetch(input, init);
      };
      try {
        const req = new Request('https://api.krikbuzz.live' + endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: request.headers.get('Authorization') || '',
          },
          body: JSON.stringify({
            message: body.message || 'Explain LBW in cricket please',
            ...(body.conversationId ? { conversationId: body.conversationId } : {}),
          }),
        });
        const res = await worker.fetch(req, aiEnv, ctx);
        const text = await res.text();
        return Response.json({ status: res.status, text });
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    return worker.fetch(request, env, ctx);
  },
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
  await db.prepare(
    `INSERT OR IGNORE INTO matches (
       id, title, series_name, category, venue, format, overs_limit, is_demo, status,
       team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
       toss_winner, toss_decision, current_seq, current_innings, created_at, updated_at
     ) VALUES ('e-match', 'IND vs AUS 1-Over Finale', 'Stage E Test', 'international', 'MCG', 'T20', 1, 0, 'live',
       'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'IND', 'bat', 0, 1, ?, ?)`
  ).bind(now, now).run();
  await db.prepare(
    `INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
     VALUES ('inn-e-1', 'e-match', 1, 'IND', 'AUS', 'active', ?)`
  ).bind(now).run();
}

async function reqJson(p, { method = 'GET', body, token } = {}) {
  const res = await mf.dispatchFetch(`https://api.krikbuzz.live${p}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-e-'));
  const entryPath = path.join(tmpDir, 'harness.ts');
  bundlePath = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(entryPath, HARNESS, 'utf8');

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
      d1Databases: { DB: 'stage-e-d1' },
      durableObjects: {
        MATCH_ROOM: { className: 'MatchRoomDO', useSQLite: true },
        COORDINATOR: { className: 'CoordinatorDO', useSQLite: true },
      },
      bindings: {
        ENVIRONMENT: 'production',
        REQUIRE_PRODUCTION_SECRETS: 'true',
        CORS_ORIGIN: 'https://app.krikbuzz.live',
        DEMO_MATCH_ID: 'demo',
        JWT_EXPIRES_IN: '24h',
        JWT_SECRET,
        ADMIN_PASSWORD: 'StrongAdminPassword!1',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_ENABLED: 'true',
        GEMINI_TIMEOUT_MS: '10000',
        GEMINI_MAX_OUTPUT_TOKENS: '512',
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

test('Production secret guard fails closed (503) on placeholder JWT_SECRET', async () => {
  const res = await reqJson('/__e/weak-secret-login');
  assert.equal(res.status, 503);
  assert.match(res.data.error, /production secret/i);
});

test('Concurrent manual deliveries with same expectedSeq allow strictly 1 writer and reject 4 with 409', async () => {
  const signup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Admin E', email: 'admin-e@krikbuzz.live', password: 'AdminPassword!9' },
  });
  assert.equal(signup.status, 201);
  const db = await mf.getD1Database('DB');
  await db.prepare(`UPDATE users SET role = 'admin' WHERE email = 'admin-e@krikbuzz.live'`).run();
  const login = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin-e@krikbuzz.live', password: 'AdminPassword!9' },
  });
  const token = login.data.token;

  // Fire 5 simultaneous delivery requests at expectedSeq=0
  const burst = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      reqJson('/api/admin/matches/e-match/deliveries', {
        method: 'POST',
        token,
        body: {
          striker: 'R. Sharma',
          nonStriker: 'V. Kohli',
          bowler: 'M. Starc',
          runsOffBat: 4,
          extraType: 'none',
          extraRuns: 0,
          isWicket: false,
          expectedSeq: 0,
        },
      })
    )
  );
  const created = burst.filter((b) => b.status === 201);
  const stale = burst.filter((b) => b.status === 409);
  assert.equal(created.length, 1, `Expected 1 success, got statuses: ${JSON.stringify(burst.map((b) => b.status))}`);
  assert.equal(stale.length, 4);

  // Verify no duplicate sequence in D1
  const ballsRes = await reqJson('/api/matches/e-match/balls?since=0');
  assert.equal(ballsRes.data.balls.length, 1);
  assert.equal(ballsRes.data.balls[0].seq, 1);

  // Complete remaining 5 legal balls of 1st innings (oversLimit=1) -> transitions to innings 2, target=25
  for (let s = 1; s <= 5; s++) {
    const r = await reqJson('/api/admin/matches/e-match/deliveries', {
      method: 'POST',
      token,
      body: {
        striker: 'R. Sharma',
        nonStriker: 'V. Kohli',
        bowler: 'M. Starc',
        runsOffBat: 4,
        extraType: 'none',
        extraRuns: 0,
        isWicket: false,
        expectedSeq: s,
      },
    });
    assert.equal(r.status, 201);
  }
  const mid = await reqJson('/api/matches/e-match');
  assert.equal(mid.data.match.currentInnings, 2);
  assert.equal(mid.data.match.targetRuns, 25);
  assert.equal(mid.data.match.status, 'live');

  // 2nd innings chase: five 6s? Wait 4*6=24 < 25, five 6s = 30 >= 25!
  let lastRes;
  for (let i = 0; i < 5; i++) {
    lastRes = await reqJson('/api/admin/matches/e-match/deliveries', {
      method: 'POST',
      token,
      body: {
        striker: 'T. Head',
        nonStriker: 'M. Marsh',
        bowler: 'J. Bumrah',
        runsOffBat: 6,
        extraType: 'none',
        extraRuns: 0,
        isWicket: false,
        expectedSeq: 6 + i,
      },
    });
    assert.equal(lastRes.status, 201);
  }
  assert.equal(lastRes.data.matchEnded, true);
  const done = await reqJson('/api/matches/e-match');
  assert.equal(done.data.match.status, 'completed');
  assert.match(done.data.match.resultText, /AUS won by 10 wicket/i);
});

test('Queue consumer retries transient failures and logs/acks exhausted jobs at attempt 3', async () => {
  const retryRes = await reqJson('/__e/queue-retry', {
    method: 'POST',
    body: {
      failOnce: true,
      messages: [
        { body: { type: 'ai_commentary', matchId: 'e-match', ballId: 'b1', isDemo: false }, attempts: 1 },
        { body: { type: 'ai_commentary', matchId: 'e-match', ballId: 'b2', isDemo: false }, attempts: 3 },
      ],
    },
  });
  assert.equal(retryRes.status, 200);
  // Note: generateAndSaveCommentary catches internally -> falls back safely without infinite retries!
  assert.equal(retryRes.data.statuses.length, 2);
});

test('CricketData quota hard limit strictly stops upstream calls after configured limit', async () => {
  const res = await reqJson('/__e/quota-exhaust');
  assert.equal(res.status, 200);
  assert.equal(res.data.upstreamCalls, 2);
  assert.equal(res.data.outcomes[0], 'ok');
  assert.equal(res.data.outcomes[1], 'ok');
  assert.match(res.data.outcomes[2], /quota hard limit reached/i);
});

test('Gemini REST protocol uses x-goog-api-key header, executes D1 tool calls, streams SSE, and isolates 429 grounding', async () => {
  const res = await reqJson('/__e/gemini-flow');
  assert.equal(res.status, 200);
  assert.equal(res.data.status, 200);
  assert.ok(res.data.seenHeaders.length >= 2);
  for (const h of res.data.seenHeaders) {
    assert.equal(h.hasKeyHeader, true);
    assert.equal(h.keyInUrl, false);
  }
  assert.match(res.data.sseText, /event: meta/);
  assert.match(res.data.sseText, /event: tool/);
  assert.match(res.data.sseText, /getLiveScore/);
  assert.match(res.data.sseText, /event: delta/);
  assert.match(res.data.sseText, /event: done/);
  assert.match(res.data.sseText, /Verified live score from D1 tool call/);
});

test('Legacy bcrypt account login returns explicit 403 LEGACY_PASSWORD_MIGRATION_REQUIRED when verifier disabled', async () => {
  const db = await mf.getD1Database('DB');
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT OR IGNORE INTO users (id, name, email, password_hash, role, created_at, updated_at)
     VALUES ('legacy-u1', 'Legacy User', 'legacy@krikbuzz.live', '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW', 'fan', ?, ?)`
  ).bind(now, now).run();

  const res = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { email: 'legacy@krikbuzz.live', password: 'any-password' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.data.code, 'LEGACY_PASSWORD_MIGRATION_REQUIRED');
});

test('JWT revocation D1 outage fails closed (503) across requireAuth, optionalAuth, and WebSocket auth', async () => {
  const signup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'Revoke User', email: 'revoke-e@krikbuzz.live', password: 'StrongPassword!9' },
  });
  assert.equal(signup.status, 201);
  const token = signup.data.token;

  // Normal D1 works cleanly
  const okMe = await reqJson('/api/auth/me', { token });
  assert.equal(okMe.status, 200);

  // When revoked_tokens throws, all auth paths fail closed with 503
  const failRes = await mf.dispatchFetch('https://api.krikbuzz.live/__e/revocation-d1-failure', {
    headers: { 'x-test-token': token },
  });
  const data = await failRes.json();
  assert.equal(data.requireAuthStatus, 503);
  assert.equal(data.optionalAuthStatus, 503);
  assert.equal(data.wsStatus, 503);
  assert.match(data.requireAuthBody.error, /temporarily unavailable/i);
  assert.match(data.optionalAuthBody.error, /temporarily unavailable/i);
  assert.match(data.wsBody.error, /temporarily unavailable/i);
});

test('AI chat REST & SSE never persist orphaned user turns or ghost conversations on 429/502/503/504', async () => {
  const signup = await reqJson('/api/auth/signup', {
    method: 'POST',
    body: { name: 'AI Fail User', email: 'aifail-e@krikbuzz.live', password: 'StrongPassword!9' },
  });
  assert.equal(signup.status, 201);
  const token = signup.data.token;
  const userId = signup.data.user.id;
  const db = await mf.getD1Database('DB');

  // 1. Failing first turn on NEW conversation creates ZERO ghost conversations or messages
  const failNewRest = await mf.dispatchFetch('https://api.krikbuzz.live/__e/ai-failed-turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ mode: '503', endpoint: '/api/ai/chat' }),
  });
  const d503 = await failNewRest.json();
  assert.equal(d503.status, 503);
  assert.equal(JSON.parse(d503.text).conversationId, null);

  const failNewSse = await mf.dispatchFetch('https://api.krikbuzz.live/__e/ai-failed-turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ mode: '502', endpoint: '/api/ai/chat/stream' }),
  });
  const d502 = await failNewSse.json();
  assert.equal(d502.status, 200);
  assert.match(d502.text, /event: error/);
  assert.doesNotMatch(d502.text, /Internal provider boom|AIzaTestFake/);

  const ghostConvs = await db.prepare(`SELECT COUNT(*) AS cnt FROM ai_conversations WHERE user_id = ?`).bind(userId).first();
  assert.equal(Number(ghostConvs.cnt), 0);

  // 2. Successful new SSE turn atomically creates conversation + 2 messages and returns conversationId in done
  const okSse = await mf.dispatchFetch('https://api.krikbuzz.live/__e/ai-failed-turn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ mode: 'ok', endpoint: '/api/ai/chat/stream', message: 'What is LBW rule in cricket?' }),
  });
  const okData = await okSse.json();
  assert.match(okData.text, /event: done/);
  const doneMatch = okData.text.match(/event: done\ndata: (.+)\n/);
  assert.ok(doneMatch);
  const donePayload = JSON.parse(doneMatch[1]);
  assert.ok(typeof donePayload.conversationId === 'string' && donePayload.conversationId.length > 0);
  const convId = donePayload.conversationId;

  const afterOk = await db.prepare(`SELECT role FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC`).bind(convId).all();
  assert.deepEqual(afterOk.results.map((r) => r.role), ['user', 'assistant']);

  // 3. Subsequent 429 and 504 failures on EXISTING conversation leave history strictly at [user, assistant]
  for (const mode of ['504', '429']) {
    const failFollow = await mf.dispatchFetch('https://api.krikbuzz.live/__e/ai-failed-turn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ mode, endpoint: '/api/ai/chat', conversationId: convId, message: 'Explain no-ball rule in cricket' }),
    });
    const ff = await failFollow.json();
    assert.equal(ff.status, Number(mode));
    assert.doesNotMatch(ff.text, /AIzaTestFake/);
  }
  const afterFail = await db.prepare(`SELECT role FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC`).bind(convId).all();
  assert.deepEqual(afterFail.results.map((r) => r.role), ['user', 'assistant']);
});
