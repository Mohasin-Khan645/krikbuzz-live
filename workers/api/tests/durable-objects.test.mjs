import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';
import { Miniflare, convertV4MiniflareOptions } from '../node_modules/miniflare/dist/src/index.js';
import { SignJWT } from 'jose';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(WORKER_ROOT, 'migrations');
const JWT_SECRET = 'stage-c-test-jwt-secret-min-32-chars!!';
const ALLOWED_ORIGIN = 'https://app.krikbuzz.live';

let tmpDir;
let bundlePath;
let mf;

function createMiniflare() {
  return new Miniflare({
    ...convertV4MiniflareOptions({
      rootPath: tmpDir,
      modules: true,
      scriptPath: bundlePath,
      compatibilityDate: '2026-03-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'test-d1-db' },
      durableObjects: {
        MATCH_ROOM: { className: 'MatchRoomDO', useSQLite: true },
        COORDINATOR: { className: 'CoordinatorDO', useSQLite: true },
      },
      bindings: {
        ENVIRONMENT: 'production',
        REQUIRE_PRODUCTION_SECRETS: 'true',
        CORS_ORIGIN: ALLOWED_ORIGIN,
        DEMO_MATCH_ID: 'demo',
        JWT_SECRET,
        GEMINI_RPM_BUDGET: '6',
        GEMINI_BACKGROUND_RPM_RESERVE: '2',
        GEMINI_MAX_CONCURRENCY: '2',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'true',
        CRICKETDATA_DAILY_HARD_LIMIT: '5',
      },
    }),
    resourcePersistencePath: path.join(tmpDir, 'persist'),
  });
}

async function applyMigrationsAndSeed(instance) {
  const db = await instance.getD1Database('DB');
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    // Execute statements cleanly (split by semicolon outside comments)
    const stripped = sql
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    const statements = stripped
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await db.prepare(stmt).run();
    }
  }

  // Seed test matches + innings + revoked token
  const matches = [
    ['match-a', 'India vs Australia — Test Room A'],
    ['match-b', 'England vs Pakistan — Test Room B'],
    ['match-gap', 'South Africa vs NZ — Gap Recovery Room'],
    ['match-recover', 'India vs England — Two-Phase Recovery Room'],
    ['match-persist', 'Australia vs WI — Restart Persistence Room'],
    ['match-guard', 'SL vs BAN — Guard & Rate-Limit Room'],
  ];

  for (const [id, title] of matches) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO matches (
           id, title, series_name, category, venue, format, overs_limit, is_demo, status,
           team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
           toss_winner, toss_decision, current_seq, current_innings
         ) VALUES (?, ?, 'Stage C Test Series', 'international', 'Test Ground', 'T20', 20, 0, 'live',
           'Team A', 'TMA', 'IN', 'Team B', 'TMB', 'AU', 'Team A', 'bat', 0, 1)`
      )
      .bind(id, title)
      .run();

    await db
      .prepare(
        `INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status)
         VALUES (?, ?, 1, 'Team A', 'Team B', 'active')`
      )
      .bind(`inn-${id}-1`, id)
      .run();
  }

  await db
    .prepare(
      `INSERT OR IGNORE INTO revoked_tokens (jti, expires_at) VALUES ('revoked-jti-1', ?)`
    )
    .bind(new Date(Date.now() + 60 * 60_000).toISOString())
    .run();
}

async function signTestJwt({ sub = 'user-1', role = 'fan', jti = 'valid-jti-1', exp = '1h', secret = JWT_SECRET } = {}) {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ role, jti })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);
}

async function insertD1Ball(db, matchId, seq, runs = 1) {
  await db
    .prepare(
      `INSERT INTO balls (
         id, match_id, innings_id, innings_number, seq, over_number, ball_in_over, is_legal,
         batter_name, non_striker_name, bowler_name, runs_off_bat, extra_runs, extra_type, total_runs,
         is_boundary, is_wicket, score_after, wickets_after, legal_balls_after, short_commentary
       ) VALUES (?, ?, ?, 1, ?, 1, ?, 1, 'Batter A', 'Batter B', 'Bowler X', ?, 0, 'none', ?, ?, 0, ?, 0, ?, ?)`
    )
    .bind(
      `ball-${matchId}-${seq}`,
      matchId,
      `inn-${matchId}-1`,
      seq,
      ((seq - 1) % 6) + 1,
      runs,
      runs,
      runs >= 4 ? 1 : 0,
      runs * seq,
      seq,
      `Delivery ${seq}: ${runs} run(s)`
    )
    .run();
}

function makeBallData(matchId, seq, runs = 1) {
  return {
    id: `ball-${matchId}-${seq}`,
    matchId,
    inningsNumber: 1,
    seq,
    overNumber: 1,
    ballInOver: ((seq - 1) % 6) + 1,
    overLabel: `0.${((seq - 1) % 6) + 1}`,
    oversAfter: `0.${((seq - 1) % 6) + 1}`,
    isLegal: true,
    batterName: 'Batter A',
    nonStrikerName: 'Batter B',
    bowlerName: 'Bowler X',
    runsOffBat: runs,
    extraRuns: 0,
    extraType: 'none',
    totalRuns: runs,
    isBoundary: runs >= 4,
    isWicket: false,
    wicketType: null,
    dismissedBatter: null,
    scoreAfter: runs * seq,
    wicketsAfter: 0,
    legalBallsAfter: seq,
    chipLabel: String(runs),
    shortCommentary: `Ball ${seq}`,
    aiCommentary: null,
    createdAt: new Date().toISOString(),
  };
}

function createCollector(ws) {
  const messages = [];
  const waiters = [];

  // Register listener BEFORE accept() so queued messages from upgrade never drop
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

  function waitFor(predicate, timeoutMs = 2000, label = 'event') {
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
  }

  return { messages, waitFor };
}

async function openWs(instance, pathAndQuery, headers = {}) {
  const resp = await instance.dispatchFetch(`https://api.krikbuzz.live${pathAndQuery}`, {
    headers: {
      Upgrade: 'websocket',
      ...headers,
    },
  });
  return resp;
}

async function doJson(ns, name, pathname, method = 'POST', body) {
  const stub = ns.get(ns.idFromName(name));
  const res = await stub.fetch(`https://internal${pathname}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-c-'));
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

  mf = createMiniflare();
  await mf.ready;
  await applyMigrationsAndSeed(mf);
});

after(async () => {
  if (mf) {
    await mf.dispose();
  }
  if (tmpDir && fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Worker health endpoint responds ok and unknown routes return 404', async () => {
  const okRes = await mf.dispatchFetch('https://api.krikbuzz.live/api/health');
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.status, 'ok');

  const notFound = await mf.dispatchFetch('https://api.krikbuzz.live/unknown');
  assert.equal(notFound.status, 404);
});

test('WebSocket validation rejects invalid matchId, invalid since, and nonexistent match', async () => {
  assert.equal((await openWs(mf, '/ws?matchId=bad%20id!&since=0')).status, 400);
  assert.equal((await openWs(mf, '/ws?matchId=match-a&since=-1')).status, 400);
  assert.equal((await openWs(mf, '/ws?matchId=match-a&since=abc')).status, 400);
  assert.equal((await openWs(mf, '/ws?matchId=does-not-exist&since=0')).status, 404);
});

test('CSWSH Origin validation allows trusted/same-host/absent origins and blocks evil origins', async () => {
  const noOrigin = await openWs(mf, '/ws?matchId=match-a&since=0');
  assert.equal(noOrigin.status, 101);
  noOrigin.webSocket.accept();
  noOrigin.webSocket.close(1000, 'done');

  const allowedOrigin = await openWs(mf, '/ws?matchId=match-a&since=0', {
    Origin: ALLOWED_ORIGIN,
  });
  assert.equal(allowedOrigin.status, 101);
  allowedOrigin.webSocket.accept();
  allowedOrigin.webSocket.close(1000, 'done');

  const sameHost = await openWs(mf, '/ws?matchId=match-a&since=0', {
    Origin: 'https://api.krikbuzz.live',
  });
  assert.equal(sameHost.status, 101);
  sameHost.webSocket.accept();
  sameHost.webSocket.close(1000, 'done');

  const evilOrigin = await openWs(mf, '/ws?matchId=match-a&since=0', {
    Origin: 'https://evil.example',
  });
  assert.equal(evilOrigin.status, 403);
});

test('WebSocket JWT authentication allows anonymous & valid tokens, rejects tampered/expired/revoked tokens', async () => {
  const anon = await openWs(mf, '/ws?matchId=match-a&since=0');
  assert.equal(anon.status, 101);
  anon.webSocket.accept();
  anon.webSocket.close(1000, 'done');

  const validJwt = await signTestJwt({ jti: 'valid-jti-ok' });
  const viaHeader = await openWs(mf, '/ws?matchId=match-a&since=0', {
    Authorization: `Bearer ${validJwt}`,
  });
  assert.equal(viaHeader.status, 101);
  viaHeader.webSocket.accept();
  viaHeader.webSocket.close(1000, 'done');

  const viaQuery = await openWs(mf, `/ws?matchId=match-a&since=0&token=${encodeURIComponent(validJwt)}`);
  assert.equal(viaQuery.status, 101);
  viaQuery.webSocket.accept();
  viaQuery.webSocket.close(1000, 'done');

  const tampered = await signTestJwt({ secret: 'wrong-secret-key-for-tamper-test!!' });
  assert.equal((await openWs(mf, '/ws?matchId=match-a&since=0', { Authorization: `Bearer ${tampered}` })).status, 401);

  const expired = await signTestJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
  assert.equal((await openWs(mf, '/ws?matchId=match-a&since=0', { Authorization: `Bearer ${expired}` })).status, 401);

  const revoked = await signTestJwt({ jti: 'revoked-jti-1' });
  assert.equal((await openWs(mf, '/ws?matchId=match-a&since=0', { Authorization: `Bearer ${revoked}` })).status, 401);
});

test('MatchRoomDO supports concurrent connections, presence updates, ping/pong, and room isolation', async () => {
  const matchNs = await mf.getDurableObjectNamespace('MATCH_ROOM');

  // 5 concurrent sockets in match-a + 1 socket in match-b
  const roomAResps = await Promise.all(
    Array.from({ length: 5 }, () => openWs(mf, '/ws?matchId=match-a&since=0'))
  );
  const roomBResp = await openWs(mf, '/ws?matchId=match-b&since=0');

  const collectorsA = roomAResps.map((r) => {
    assert.equal(r.status, 101);
    return createCollector(r.webSocket);
  });
  const collectorB = createCollector(roomBResp.webSocket);

  await collectorsA[0].waitFor((m) => m.type === 'connected', 2000, 'connected');
  await collectorsA[0].waitFor((m) => m.type === 'presence' && m.onlineCount === 5, 2000, 'presence=5');
  await collectorB.waitFor((m) => m.type === 'connected' && m.matchId === 'match-b', 2000, 'match-b connected');

  // Ping/Pong over Hibernation handler
  roomAResps[0].webSocket.send(JSON.stringify({ type: 'ping' }));
  await collectorsA[0].waitFor((m) => m.type === 'pong', 2000, 'pong');

  // Broadcast on match-a must NOT leak into match-b
  const alloc = await doJson(matchNs, 'match-a', '/internal/allocate', 'POST', {
    matchId: 'match-a',
    idempotencyKey: 'iso-1',
  });
  assert.equal(alloc.status, 200);
  assert.equal(alloc.data.seq, 1);

  const commit = await doJson(matchNs, 'match-a', '/internal/commit', 'POST', {
    matchId: 'match-a',
    seq: 1,
    idempotencyKey: 'iso-1',
    ballData: makeBallData('match-a', 1, 4),
  });
  assert.equal(commit.status, 200);
  assert.equal(commit.data.duplicate, false);

  for (const c of collectorsA) {
    await c.waitFor((m) => m.type === 'ball' && m.seq === 1, 2000, 'match-a ball 1');
  }

  // Attempting to inject match-b event into match-a DO must be rejected
  const cross = await doJson(matchNs, 'match-a', '/internal/broadcast', 'POST', {
    event: { type: 'chat', matchId: 'match-b', data: { content: 'leak' } },
  });
  assert.equal(cross.status, 400);

  // Brief pause then confirm match-b never got any ball or chat event
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    collectorB.messages.filter((m) => m.type === 'ball' || m.type === 'chat').length,
    0
  );

  // Closing one client updates presence to 4
  roomAResps[4].webSocket.close(1000, 'bye');
  await collectorsA[0].waitFor((m) => m.type === 'presence' && m.onlineCount === 4, 2000, 'presence=4');

  for (let i = 0; i < 4; i++) roomAResps[i].webSocket.close(1000, 'done');
  roomBResp.webSocket.close(1000, 'done');
});

test('MatchRoomDO allocates unique monotonic sequences under concurrency, replays cleanly, and deduplicates events', async () => {
  const matchNs = await mf.getDurableObjectNamespace('MATCH_ROOM');

  // 10 concurrent allocations on match-a (seq 1 already committed above)
  const allocations = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      doJson(matchNs, 'match-a', '/internal/allocate', 'POST', {
        matchId: 'match-a',
        idempotencyKey: `conc-${i}`,
      })
    )
  );

  const seqs = allocations.map((a) => a.data.seq).sort((x, y) => x - y);
  assert.deepEqual(seqs, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

  // Idempotent retry on same key returns existing pending seq (no new allocation)
  const retryAlloc = await doJson(matchNs, 'match-a', '/internal/allocate', 'POST', {
    matchId: 'match-a',
    idempotencyKey: 'conc-0',
  });
  assert.equal(retryAlloc.data.status, 'pending');
  assert.equal(retryAlloc.data.seq, allocations[0].data.seq);

  // Commit balls 2..11
  for (let i = 0; i < allocations.length; i++) {
    const seq = allocations[i].data.seq;
    const res = await doJson(matchNs, 'match-a', '/internal/commit', 'POST', {
      matchId: 'match-a',
      seq,
      idempotencyKey: `conc-${i}`,
      ballData: makeBallData('match-a', seq, i % 4),
    });
    assert.equal(res.data.ok, true);
    assert.equal(res.data.duplicate, false);
  }

  // Duplicate allocate & duplicate commit are idempotent
  const dupAlloc = await doJson(matchNs, 'match-a', '/internal/allocate', 'POST', {
    matchId: 'match-a',
    idempotencyKey: 'conc-0',
  });
  assert.equal(dupAlloc.data.status, 'duplicate');
  assert.equal(dupAlloc.data.committed, true);

  const dupCommit = await doJson(matchNs, 'match-a', '/internal/commit', 'POST', {
    matchId: 'match-a',
    seq: allocations[0].data.seq,
    idempotencyKey: 'conc-0',
    ballData: makeBallData('match-a', allocations[0].data.seq, 6),
  });
  assert.equal(dupCommit.data.duplicate, true);
  assert.equal(dupCommit.data.deliveredCount, 0);

  // Replay from since=6 must return strictly 7,8,9,10,11 + replay_complete(recoveredCount=5, lastSeq=11)
  const replayResp = await openWs(mf, '/ws?matchId=match-a&since=6');
  assert.equal(replayResp.status, 101);
  const rc = createCollector(replayResp.webSocket);
  const done = await rc.waitFor((m) => m.type === 'replay_complete', 2000, 'replay_complete');
  const replayedSeqs = rc.messages.filter((m) => m.type === 'ball').map((m) => m.seq);

  assert.deepEqual(replayedSeqs, [7, 8, 9, 10, 11]);
  assert.equal(done.recoveredCount, 5);
  assert.equal(done.lastSeq, 11);

  replayResp.webSocket.close(1000, 'done');
});

test('MatchRoomDO falls back to D1 replay when DO journal is cold or has sequence gaps', async () => {
  const db = await mf.getD1Database('DB');
  for (let seq = 1; seq <= 4; seq++) {
    await insertD1Ball(db, 'match-gap', seq, seq);
  }

  // Cold DO (no journal entries yet) must seamlessly replay 1..4 from D1
  const wsResp = await openWs(mf, '/ws?matchId=match-gap&since=0');
  assert.equal(wsResp.status, 101);
  const c = createCollector(wsResp.webSocket);
  await c.waitFor((m) => m.type === 'ball' && m.seq === 4, 2000, 'D1 ball 4');
  const seqs = c.messages.filter((m) => m.type === 'ball').map((m) => m.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4]);
  wsResp.webSocket.close(1000, 'done');

  // Partial replay with since=1 must emit 2,3,4 + replay_complete
  const ws2 = await openWs(mf, '/ws?matchId=match-gap&since=1');
  const c2 = createCollector(ws2.webSocket);
  const done = await c2.waitFor((m) => m.type === 'replay_complete', 2000, 'replay_complete gap');
  assert.deepEqual(c2.messages.filter((m) => m.type === 'ball').map((m) => m.seq), [2, 3, 4]);
  assert.equal(done.recoveredCount, 3);
  assert.equal(done.lastSeq, 4);
  ws2.webSocket.close(1000, 'done');
});

test('Two-phase D1 <-> DO failure recovery handles rollback, crash-before-D1, and crash-after-D1', async () => {
  const db = await mf.getD1Database('DB');
  const matchNs = await mf.getDurableObjectNamespace('MATCH_ROOM');

  const wsResp = await openWs(mf, '/ws?matchId=match-recover&since=0');
  const collector = createCollector(wsResp.webSocket);
  await collector.waitFor((m) => m.type === 'connected', 2000, 'connected');

  // 1) Allocate then explicit rollback (D1 write failed)
  const a1 = await doJson(matchNs, 'match-recover', '/internal/allocate', 'POST', {
    matchId: 'match-recover',
    idempotencyKey: 'rb-1',
  });
  assert.equal(a1.data.seq, 1);
  const rb1 = await doJson(matchNs, 'match-recover', '/internal/rollback', 'POST', {
    seq: 1,
    idempotencyKey: 'rb-1',
  });
  assert.equal(rb1.data.rolledBack, true);
  assert.equal(rb1.data.highWaterSeq, 0);

  // 2) Crash before D1 write -> reconcile with forceStaleCleanup clears pending row without broadcast
  const a2 = await doJson(matchNs, 'match-recover', '/internal/allocate', 'POST', {
    matchId: 'match-recover',
    idempotencyKey: 'crash-before-d1',
  });
  assert.equal(a2.data.seq, 1);
  const recBefore = await doJson(matchNs, 'match-recover', '/internal/reconcile', 'POST', {
    forceStaleCleanup: true,
  });
  assert.deepEqual(recBefore.data.cleared, [1]);
  assert.deepEqual(recBefore.data.promoted, []);
  assert.equal(collector.messages.filter((m) => m.type === 'ball').length, 0);

  // 3) Crash AFTER D1 write (Worker died before calling /internal/commit)
  const a3 = await doJson(matchNs, 'match-recover', '/internal/allocate', 'POST', {
    matchId: 'match-recover',
    idempotencyKey: 'crash-after-d1',
  });
  assert.equal(a3.data.seq, 1);
  await insertD1Ball(db, 'match-recover', 1, 6);

  const recAfter = await doJson(matchNs, 'match-recover', '/internal/reconcile', 'POST', {
    forceStaleCleanup: false,
  });
  assert.deepEqual(recAfter.data.promoted, [1]);
  assert.deepEqual(recAfter.data.cleared, []);
  const promotedBall = await collector.waitFor((m) => m.type === 'ball' && m.seq === 1, 2000, 'promoted ball 1');
  assert.equal(promotedBall.data.totalRuns, 6);

  // Rollback MUST refuse to roll back an already committed delivery
  const badRb = await doJson(matchNs, 'match-recover', '/internal/rollback', 'POST', {
    seq: 1,
    idempotencyKey: 'crash-after-d1',
  });
  assert.equal(badRb.data.rolledBack, false);
  assert.equal(badRb.data.alreadyCommitted, true);

  wsResp.webSocket.close(1000, 'done');
});

test('MatchRoomDO guards against oversized payloads, malformed JSON, and client message flooding', async () => {
  const wsResp = await openWs(mf, '/ws?matchId=match-guard&since=0');
  const c = createCollector(wsResp.webSocket);
  await c.waitFor((m) => m.type === 'connected', 2000, 'connected');

  wsResp.webSocket.send('x'.repeat(17 * 1024));
  await c.waitFor((m) => m.type === 'error' && /too large/i.test(m.error), 2000, 'oversize error');

  wsResp.webSocket.send('{not-json');
  await c.waitFor((m) => m.type === 'error' && /Malformed/i.test(m.error), 2000, 'malformed error');

  for (let i = 0; i < 22; i++) {
    wsResp.webSocket.send(JSON.stringify({ type: 'ping' }));
  }
  await c.waitFor((m) => m.type === 'error' && /Rate limit/i.test(m.error), 2000, 'rate limit error');

  wsResp.webSocket.close(1000, 'done');
});

test('Durable Object state persists across full workerd/Miniflare restart and resumes cleanly', async () => {
  const matchNs1 = await mf.getDurableObjectNamespace('MATCH_ROOM');
  for (let seq = 1; seq <= 3; seq++) {
    const a = await doJson(matchNs1, 'match-persist', '/internal/allocate', 'POST', {
      matchId: 'match-persist',
      idempotencyKey: `persist-${seq}`,
    });
    assert.equal(a.data.seq, seq);
    await doJson(matchNs1, 'match-persist', '/internal/commit', 'POST', {
      matchId: 'match-persist',
      seq,
      idempotencyKey: `persist-${seq}`,
      ballData: makeBallData('match-persist', seq, 2),
    });
  }

  // Simulate full DO eviction + runtime restart
  await mf.dispose();
  mf = createMiniflare();
  await mf.ready;

  const matchNs2 = await mf.getDurableObjectNamespace('MATCH_ROOM');
  const stateAfter = await doJson(matchNs2, 'match-persist', '/internal/state', 'GET');
  assert.equal(stateAfter.data.lastSeq, 3);
  assert.equal(stateAfter.data.journalCount, 3);

  // Allocate & commit ball 4 — must NOT collide with persisted 1..3
  const a4 = await doJson(matchNs2, 'match-persist', '/internal/allocate', 'POST', {
    matchId: 'match-persist',
    idempotencyKey: 'persist-4',
  });
  assert.equal(a4.data.seq, 4);
  await doJson(matchNs2, 'match-persist', '/internal/commit', 'POST', {
    matchId: 'match-persist',
    seq: 4,
    idempotencyKey: 'persist-4',
    ballData: makeBallData('match-persist', 4, 4),
  });

  // Reconnect with since=2 -> receives exactly 3, 4 + replay_complete
  const wsResp = await openWs(mf, '/ws?matchId=match-persist&since=2');
  assert.equal(wsResp.status, 101);
  const c = createCollector(wsResp.webSocket);
  const done = await c.waitFor((m) => m.type === 'replay_complete', 2000, 'post-restart replay');
  assert.deepEqual(c.messages.filter((m) => m.type === 'ball').map((m) => m.seq), [3, 4]);
  assert.equal(done.recoveredCount, 2);
  assert.equal(done.lastSeq, 4);

  wsResp.webSocket.close(1000, 'done');
});

test('CoordinatorDO enforces atomic rate limits under 20 concurrent requests', async () => {
  const coordNs = await mf.getDurableObjectNamespace('COORDINATOR');
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      doJson(coordNs, 'global', '/rate-limit', 'POST', {
        namespace: 'chat',
        subject: 'user-race',
        maxRequests: 5,
        windowMs: 60_000,
      })
    )
  );
  const allowed = results.filter((r) => r.data.allowed);
  const denied = results.filter((r) => !r.data.allowed);
  assert.equal(allowed.length, 5);
  assert.equal(denied.length, 15);
  for (const d of denied) {
    assert.ok(d.data.retryAfterMs > 0);
  }
});

test('CoordinatorDO enforces AI concurrency, priority reserve, and isolated search grounding cooldown', async () => {
  const coordNs = await mf.getDurableObjectNamespace('COORDINATOR');

  // 6 concurrent background commentary requests; maxConcurrency = 2 -> exactly 2 acquire
  const burst = await Promise.all(
    Array.from({ length: 6 }, () =>
      doJson(coordNs, 'global', '/ai/acquire', 'POST', {
        category: 'commentary',
        rpmBudget: 6,
        backgroundReserve: 2,
        maxConcurrency: 2,
      })
    )
  );
  const acquired = burst.filter((r) => r.data.allowed);
  assert.equal(acquired.length, 2);

  // Release both leases
  for (const a of acquired) {
    await doJson(coordNs, 'global', '/ai/release', 'POST', { leaseId: a.data.leaseId });
  }

  // Acquire 2 more commentary slots -> hits rpmUsed = 4 (rpmBudget 6 - reserve 2)
  const c3 = await doJson(coordNs, 'global', '/ai/acquire', 'POST', { category: 'commentary' });
  const c4 = await doJson(coordNs, 'global', '/ai/acquire', 'POST', { category: 'commentary' });
  assert.equal(c3.data.allowed, true);
  assert.equal(c4.data.allowed, true);
  await doJson(coordNs, 'global', '/ai/release', 'POST', { leaseId: c3.data.leaseId });
  await doJson(coordNs, 'global', '/ai/release', 'POST', { leaseId: c4.data.leaseId });

  // 5th commentary request MUST be reserved for priority ask_ai/ask_match
  const c5 = await doJson(coordNs, 'global', '/ai/acquire', 'POST', { category: 'commentary' });
  assert.equal(c5.data.allowed, false);
  assert.equal(c5.data.reason, 'reserved_for_priority');

  // Priority ask_ai CAN still acquire the reserved 2 slots
  const p1 = await doJson(coordNs, 'global', '/ai/acquire', 'POST', { category: 'ask_ai' });
  const p2 = await doJson(coordNs, 'global', '/ai/acquire', 'POST', { category: 'ask_match' });
  assert.equal(p1.data.allowed, true);
  assert.equal(p2.data.allowed, true);
  await doJson(coordNs, 'global', '/ai/release', 'POST', { leaseId: p1.data.leaseId });
  await doJson(coordNs, 'global', '/ai/release', 'POST', { leaseId: p2.data.leaseId });

  // Search grounding quota hit must NOT trigger generation cooldown
  await doJson(coordNs, 'global', '/ai/outcome', 'POST', {
    category: 'ask_ai',
    ok: false,
    searchGroundingQuotaHit: true,
    searchGroundingError: '429 grounding',
  });
  const telemetry = await doJson(coordNs, 'global', '/ai/telemetry', 'GET');
  assert.equal(telemetry.data.searchGroundingStatus, 'quota_exhausted');
  assert.equal(telemetry.data.generationCooldownSeconds, 0);
  assert.equal(telemetry.data.concurrency.inFlight, 0);
});

test('CoordinatorDO enforces atomic CricketData daily quota and monotonic reconciliation', async () => {
  const coordNs = await mf.getDurableObjectNamespace('COORDINATOR');

  const reserves = await Promise.all(
    Array.from({ length: 15 }, () =>
      doJson(coordNs, 'global', '/quota/reserve', 'POST', {
        provider: 'cricketdata',
        hardLimit: 5,
      })
    )
  );
  assert.equal(reserves.filter((r) => r.data.allowed).length, 5);
  assert.equal(reserves.filter((r) => !r.data.allowed).length, 10);

  // Higher provider usage advances counter monotonically
  await doJson(coordNs, 'global', '/quota/reconcile', 'POST', {
    provider: 'cricketdata',
    hitsToday: 7,
    hitsLimit: 100,
  });
  const s1 = await doJson(coordNs, 'global', '/quota/status?provider=cricketdata', 'GET');
  assert.equal(s1.data.usedToday, 7);
  assert.equal(s1.data.blocked, true);

  // Stale lower provider response must NOT roll back usage
  await doJson(coordNs, 'global', '/quota/reconcile', 'POST', {
    provider: 'cricketdata',
    hitsToday: 3,
    hitsLimit: 100,
  });
  const s2 = await doJson(coordNs, 'global', '/quota/status?provider=cricketdata', 'GET');
  assert.equal(s2.data.usedToday, 7);
});

test('CoordinatorDO enforces atomic sync locks with owner-token release', async () => {
  const coordNs = await mf.getDurableObjectNamespace('COORDINATOR');

  const attempts = await Promise.all(
    Array.from({ length: 10 }, () =>
      doJson(coordNs, 'global', '/lock/acquire', 'POST', {
        lockKey: 'sync:matches',
        ttlMs: 30_000,
      })
    )
  );

  const winners = attempts.filter((a) => a.data.acquired);
  assert.equal(winners.length, 1);
  const ownerToken = winners[0].data.token;
  assert.ok(ownerToken);

  // Wrong token cannot release
  const badRel = await doJson(coordNs, 'global', '/lock/release', 'POST', {
    lockKey: 'sync:matches',
    token: 'wrong-token',
  });
  assert.equal(badRel.data.released, false);

  // Valid owner token releases
  const goodRel = await doJson(coordNs, 'global', '/lock/release', 'POST', {
    lockKey: 'sync:matches',
    token: ownerToken,
  });
  assert.equal(goodRel.data.released, true);

  // Next caller can now acquire
  const next = await doJson(coordNs, 'global', '/lock/acquire', 'POST', {
    lockKey: 'sync:matches',
    ttlMs: 30_000,
  });
  assert.equal(next.data.acquired, true);
});
