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
const LIVE_MIGRATIONS_DIR = path.join(WORKER_ROOT, 'migrations');
const HIST_MIGRATION = path.join(WORKER_ROOT, 'history-migrations', '0001_history_init.sql');

let tmpDir;
let mf;

const HARNESS = `
import worker, { MatchRoomDO, CoordinatorDO } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'index.ts').replace(/\\/g, '/'))};
import { classifyCricketIntent } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'aiIntentRouter.ts').replace(/\\/g, '/'))};
import { executeCricketTool } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'cricketTools.ts').replace(/\\/g, '/'))};
import { cacheClear } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'utils', 'cache.ts').replace(/\\/g, '/'))};

export { MatchRoomDO, CoordinatorDO };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const mode = url.searchParams.get('__mode');

    // Switch effective HISTORY_DB binding per test mode without extra Miniflare instances
    let effectiveEnv = env;
    if (mode === 'partial') effectiveEnv = { ...env, HISTORY_DB: env.HISTORY_PARTIAL_DB };
    else if (mode === 'unbound') effectiveEnv = { ...env, HISTORY_DB: undefined };
    else if (mode === 'empty') effectiveEnv = { ...env, HISTORY_DB: env.HISTORY_EMPTY_DB };

    if (url.pathname === '/__h/clear-cache') {
      cacheClear();
      return Response.json({ ok: true });
    }

    if (url.pathname === '/__h/intents') {
      const hasHistoryDb = url.searchParams.get('hasHistoryDb') === 'true';
      const hasActiveMatchId = url.searchParams.get('hasMatch') === 'true';
      const q = url.searchParams.get('q') || '';
      const plan = classifyCricketIntent(q, { hasHistoryDb, hasActiveMatchId });
      return Response.json({
        intent: plan.intent,
        allowedToolNames: plan.allowedToolNames,
        needsExternalResearch: plan.needsExternalResearch,
        cacheTtlSeconds: plan.cacheTtlSeconds,
      });
    }

    if (url.pathname === '/__h/tool') {
      const body = await request.json();
      cacheClear();
      const res = await executeCricketTool(effectiveEnv, body.tool, body.args, {});
      return Response.json(res);
    }

    if (mode) {
      url.searchParams.delete('__mode');
      const cleaned = new Request(url.toString(), request);
      return worker.fetch(cleaned, effectiveEnv, ctx);
    }

    return worker.fetch(request, effectiveEnv, ctx);
  },
};
`;

async function applySqlFile(d1, filePath) {
  const sql = fs.readFileSync(filePath, 'utf8');
  const stripped = sql.split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
  for (const stmt of stripped.split(';').map((s) => s.trim()).filter(Boolean)) {
    await d1.prepare(stmt).run();
  }
}

async function seedFullHistory(d1) {
  await applySqlFile(d1, HIST_MIGRATION);
  const ts = '2026-12-28T00:00:00.000Z';
  const stmts = [
    `INSERT INTO hist_players (cricsheet_id, name, normalized_name, country, formats, created_at, updated_at) VALUES
      ('ba607b88', 'V Kohli', 'v kohli', 'India', 'ODI,T20,T20I,Test', '${ts}', '${ts}'),
      ('740742ef', 'RG Sharma', 'rg sharma', 'India', 'ODI,T20,T20I,Test', '${ts}', '${ts}'),
      ('a1cbdeeb', 'Rohit Sharma', 'rohit sharma', 'Indonesia', 'T20I', '${ts}', '${ts}'),
      ('462411b3', 'JJ Bumrah', 'jj bumrah', 'India', 'ODI,T20,T20I,Test', '${ts}', '${ts}'),
      ('5d2eda89', 'S Mandhana', 's mandhana', 'India', 'ODI,T20,T20I,Test', '${ts}', '${ts}'),
      ('dom00001', 'A Domestic', 'a domestic', NULL, 'T20', '${ts}', '${ts}')`,
    `INSERT INTO hist_career_stats (
      player_id, format, competition_scope, gender, matches, innings, not_outs, dismissals, runs, balls_faced,
      high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks, batting_avg_x100, strike_rate_x100,
      bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers, best_bowling_wkts, best_bowling_runs,
      bowling_avg_x100, economy_x100, bowling_sr_x100, updated_at
    ) VALUES
      ('ba607b88', 'T20', 'IPL', 'male', 282, 275, 44, 231, 9336, 6926, 113, 1, 9, 68, 844, 316, 10, 4042, 13480, 26, 251, 368, 4, 0, 0, 1, 13, 9200, 880, 6275, '${ts}'),
      ('ba607b88', 'T20I', 'INTL', 'male', 118, 112, 30, 82, 3963, 2915, 94, 1, 0, 37, 348, 115, 5, 4833, 13595, 13, 152, 204, 4, 0, 0, 1, 13, 5100, 805, 3800, '${ts}'),
      ('740742ef', 'T20', 'IPL', 'male', 281, 276, 31, 245, 7329, 5514, 109, 1, 2, 49, 661, 323, 18, 2991, 13292, 32, 339, 453, 15, 1, 0, 4, 6, 3020, 802, 2260, '${ts}'),
      ('a1cbdeeb', 'T20I', 'INTL', 'male', 3, 3, 0, 3, 45, 40, 22, 0, 0, 0, 4, 1, 0, 1500, 11250, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '${ts}'),
      ('462411b3', 'T20', 'IPL', 'male', 158, 30, 22, 8, 75, 86, 16, 1, 0, 0, 6, 1, 2, 938, 8721, 158, 3631, 4441, 187, 3, 2, 5, 10, 2375, 734, 1942, '${ts}'),
      ('5d2eda89', 'T20I', 'INTL', 'female', 165, 157, 15, 142, 4612, 3552, 124, 0, 2, 36, 622, 107, 8, 3248, 12984, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '${ts}')`,
    `INSERT INTO hist_season_stats (
      player_id, season_year, format, competition, gender, matches, innings, not_outs, dismissals, runs, balls_faced,
      high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks, batting_avg_x100, strike_rate_x100,
      bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers, best_bowling_wkts, best_bowling_runs,
      bowling_avg_x100, economy_x100, bowling_sr_x100, updated_at
    ) VALUES
      ('ba607b88', 2024, 'T20', 'IPL', 'male', 15, 15, 3, 12, 741, 479, 113, 1, 1, 5, 62, 38, 0, 6175, 15470, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '${ts}'),
      ('ba607b88', 2025, 'T20', 'IPL', 'male', 15, 15, 3, 12, 657, 454, 73, 1, 0, 8, 66, 19, 0, 5475, 14471, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '${ts}'),
      ('462411b3', 2024, 'T20', 'IPL', 'male', 13, 3, 2, 1, 14, 18, 8, 1, 0, 0, 1, 0, 0, 1400, 7778, 13, 311, 336, 20, 0, 1, 5, 21, 1680, 648, 1555, '${ts}')`,
    `INSERT INTO hist_competition_records (competition, gender, metric, rank, player_id, value, season_year, updated_at) VALUES
      ('IPL', 'male', 'runs', 1, 'ba607b88', 9336, NULL, '${ts}'),
      ('IPL', 'male', 'runs', 2, '740742ef', 7329, NULL, '${ts}'),
      ('IPL', 'male', 'wickets', 1, '462411b3', 187, NULL, '${ts}')`,
    `INSERT INTO hist_metadata (dataset_name, license, attribution, coverage_from, coverage_to, imported_at, dataset_version, source_details) VALUES
      ('cricsheet-historical', 'ODC-By 1.0', 'Historical cricket match data provided by Cricsheet (https://cricsheet.org/) under the Open Data Commons Attribution License (ODC-By 1.0).', '2001-12-19', '2026-12-21', '${ts}', '2026-12-28-t20i-fix', '{"matchesProcessed":23661}')`,
  ];
  for (const s of stmts) await d1.prepare(s).run();
}

async function seedPartialHistory(d1) {
  // Mirrors current remote krikbuzz-history-db state: players + career only, season/records/metadata EMPTY
  await applySqlFile(d1, HIST_MIGRATION);
  const ts = '2026-12-28T00:00:00.000Z';
  await d1.prepare(
    `INSERT INTO hist_players (cricsheet_id, name, normalized_name, country, formats, created_at, updated_at) VALUES
      ('ba607b88', 'V Kohli', 'v kohli', 'India', 'ODI,T20,T20I,Test', '${ts}', '${ts}')`
  ).run();
  await d1.prepare(
    `INSERT INTO hist_career_stats (
      player_id, format, competition_scope, gender, matches, innings, not_outs, dismissals, runs, balls_faced,
      high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks, batting_avg_x100, strike_rate_x100,
      bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers, best_bowling_wkts, best_bowling_runs,
      bowling_avg_x100, economy_x100, bowling_sr_x100, updated_at
    ) VALUES ('ba607b88', 'T20', 'IPL', 'male', 282, 275, 44, 231, 9336, 6926, 113, 1, 9, 68, 844, 316, 10, 4042, 13480, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, '${ts}')`
  ).run();
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-hist-api-'));
  const entry = path.join(tmpDir, 'harness.ts');
  const out = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(entry, HARNESS, 'utf8');
  await build({
    entryPoints: [entry],
    outfile: out,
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
      scriptPath: out,
      compatibilityDate: '2026-03-01',
      compatibilityFlags: ['nodejs_compat'],
      d1Databases: {
        DB: 'live-test-d1',
        HISTORY_DB: 'hist-full-d1',
        HISTORY_PARTIAL_DB: 'hist-partial-d1',
        HISTORY_EMPTY_DB: 'hist-empty-d1',
      },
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
        JWT_SECRET: 'hist-api-strong-secret-key-at-least-32-chars!!',
        ADMIN_PASSWORD: 'HistApiStrongPassword!1',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_ENABLED: 'false',
        GEMINI_TIMEOUT_MS: '10000',
        GEMINI_MAX_OUTPUT_TOKENS: '512',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'false',
        GEMINI_RPM_BUDGET: '30',
        GEMINI_BACKGROUND_RPM_RESERVE: '4',
        GEMINI_MAX_CONCURRENCY: '5',
        CRICKET_DATA_PROVIDER: 'cricketdata',
        CRICKET_DATA_BASE_URL: 'https://api.cricapi.com/v1',
        CRICKETDATA_DAILY_HARD_LIMIT: '80',
        CRICKET_SYNC_ENABLED: 'false',
        ALLOW_LEGACY_BCRYPT_VERIFY: 'false',
      },
    }),
    resourcePersistencePath: path.join(tmpDir, 'persist'),
  });
  await mf.ready;

  const liveDb = await mf.getD1Database('DB');
  for (const file of fs.readdirSync(LIVE_MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    await applySqlFile(liveDb, path.join(LIVE_MIGRATIONS_DIR, file));
  }
  await seedFullHistory(await mf.getD1Database('HISTORY_DB'));
  await seedPartialHistory(await mf.getD1Database('HISTORY_PARTIAL_DB'));
  await applySqlFile(await mf.getD1Database('HISTORY_EMPTY_DB'), HIST_MIGRATION);
});

after(async () => {
  if (mf) await mf.dispose();
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function clearCache() {
  await mf.dispatchFetch('https://api.krikbuzz.live/__h/clear-cache');
}

test('Historical API supports lookup, search, country filter, career, seasons, records, leaderboards, compare & pagination', async () => {
  await clearCache();

  // Status
  const stRes = await mf.dispatchFetch('https://api.krikbuzz.live/api/history/status');
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.isComplete, true);
  assert.equal(st.license, 'ODC-By 1.0');
  assert.equal(st.coverageFrom, '2001-12-19');
  assert.equal(st.coverageTo, '2026-12-21');

  // Known player lookup
  const pRes = await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88');
  assert.equal(pRes.status, 200);
  const p = await pRes.json();
  assert.equal(p.player.name, 'V Kohli');
  assert.equal(p.career.length, 2);

  // Partial search + country filter + pagination boundaries
  const s1 = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players?q=koh&country=India&limit=1&offset=0')).json();
  assert.equal(s1.players.length, 1);
  assert.equal(s1.players[0].id, 'ba607b88');
  assert.equal(s1.pagination.hasMore, false);

  const page1 = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players?country=India&limit=2&offset=0')).json();
  assert.equal(page1.players.length, 2);
  assert.equal(page1.pagination.hasMore, true);
  const page2 = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players?country=India&limit=2&offset=2')).json();
  assert.equal(page2.players.length, 2);
  assert.equal(page2.pagination.hasMore, false);

  // Career stats filtered by scope/format/gender
  const car = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88/career?scope=INTL&format=T20I&gender=male')).json();
  assert.equal(car.career.length, 1);
  assert.equal(car.career[0].runs, 3963);
  assert.equal(car.career[0].battingAvg, 48.33);
  assert.equal(car.career[0].highScoreDisplay, '94*');

  // Season stats
  const sea = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88/seasons?competition=IPL&seasonYear=2024')).json();
  assert.equal(sea.seasons.length, 1);
  assert.equal(sea.seasons[0].runs, 741);

  // Competition records
  const rec = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/records?competition=IPL&gender=male&metric=runs&limit=5')).json();
  assert.equal(rec.records.length, 2);
  assert.equal(rec.records[0].playerName, 'V Kohli');
  assert.equal(rec.records[0].value, 9336);

  // Batting & bowling leaderboards (career & season)
  const batLb = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/leaderboards/batting?scope=IPL&format=T20&gender=male&limit=5')).json();
  assert.equal(batLb.leaders[0].playerName, 'V Kohli');
  assert.equal(batLb.leaders[0].runs, 9336);

  const bowlLb = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/leaderboards/bowling?scope=IPL&format=T20&gender=male&limit=5')).json();
  assert.equal(bowlLb.leaders[0].playerName, 'JJ Bumrah');
  assert.equal(bowlLb.leaders[0].wickets, 187);

  const seaBowl = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/leaderboards/bowling?seasonYear=2024&competition=IPL&format=T20&gender=male')).json();
  assert.equal(seaBowl.leaders[0].playerName, 'JJ Bumrah');
  assert.equal(seaBowl.leaders[0].wickets, 20);

  // Player comparison
  const cmp = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/compare?playerA=Virat+Kohli&playerB=Rohit+Sharma&scope=IPL&format=T20&gender=male')).json();
  assert.equal(cmp.playerA.player.id, 'ba607b88');
  assert.equal(cmp.playerB.player.id, '740742ef');
  assert.equal(cmp.playerA.stats[0].runs, 9336);
  assert.equal(cmp.playerB.stats[0].runs, 7329);
});

test('Historical API validates inputs, blocks SQL injection, returns 404/400/503 cleanly & preserves admin auth', async () => {
  await clearCache();

  // Missing player -> 404
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/nonexistent99')).status, 404);
  // Invalid format, gender, limit, offset, player ID -> 400
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88/career?format=T10')).status, 400);
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88/career?gender=mixed')).status, 400);
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players?limit=999')).status, 400);
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players?offset=-1')).status, 400);
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/a;DROP')).status, 400);
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/history/records?metric=invalid')).status, 400);

  // SQL injection payload safely parameterized -> returns 0 players, no error/leak
  const sqli = await mf.dispatchFetch(`https://api.krikbuzz.live/api/history/players?q=${encodeURIComponent("' OR '1'='1")}`);
  assert.equal(sqli.status, 200);
  assert.equal((await sqli.json()).players.length, 0);

  // Unbound HISTORY_DB -> clean 503
  const unbound = await mf.dispatchFetch('https://api.krikbuzz.live/api/history/status?__mode=unbound');
  assert.equal(unbound.status, 503);
  const unboundBody = await unbound.json();
  assert.match(unboundBody.error, /not configured/i);

  // Existing protected admin endpoint still requires auth (401)
  assert.equal((await mf.dispatchFetch('https://api.krikbuzz.live/api/providers/status')).status, 401);
});

test('Partial and empty historical databases honestly disclose incomplete import status', async () => {
  await clearCache();
  const partialSt = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/status?__mode=partial')).json();
  assert.equal(partialSt.isComplete, false);
  assert.equal(partialSt.tables.hist_players, true);
  assert.equal(partialSt.tables.hist_career_stats, true);
  assert.equal(partialSt.tables.hist_season_stats, false);
  assert.equal(partialSt.tables.hist_competition_records, false);
  assert.match(partialSt.coverageNote, /INCOMPLETE/i);

  await clearCache();
  const partialSea = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/players/ba607b88/seasons?__mode=partial')).json();
  assert.equal(partialSea.seasons.length, 0);
  assert.equal(partialSea.meta.isComplete, false);

  await clearCache();
  const emptyRec = await (await mf.dispatchFetch('https://api.krikbuzz.live/api/history/records?competition=IPL&__mode=empty')).json();
  assert.equal(emptyRec.records.length, 0);
  assert.equal(emptyRec.meta.isComplete, false);
  assert.match(emptyRec.meta.coverageNote, /empty/i);
});

test('AI intent router and historical cricket tools integrate cleanly without breaking live routing', async () => {
  const intentOf = async (q, hasHistoryDb = true, hasMatch = false) =>
    (await (await mf.dispatchFetch(`https://api.krikbuzz.live/__h/intents?q=${encodeURIComponent(q)}&hasHistoryDb=${hasHistoryDb}&hasMatch=${hasMatch}`)).json());

  // With HISTORY_DB bound
  const career = await intentOf("What are Virat Kohli's career T20 statistics?");
  assert.equal(career.intent, 'player_stats');
  assert.ok(career.allowedToolNames.includes('getHistoricalPlayerStats'));

  const rec = await intentOf('Who has scored the most runs in IPL history?');
  assert.equal(rec.intent, 'historical_records');
  assert.ok(rec.allowedToolNames.includes('getHistoricalRecords'));
  assert.equal(rec.needsExternalResearch, false);

  const sea = await intentOf("Show Virat Kohli's season-wise performance in IPL");
  assert.equal(sea.intent, 'season_stats');
  assert.ok(sea.allowedToolNames.includes('getHistoricalSeasonStats'));

  const cmp = await intentOf('Compare Virat Kohli and Rohit Sharma');
  assert.equal(cmp.intent, 'player_stats');
  assert.deepEqual(cmp.allowedToolNames, ['compareHistoricalPlayers']);

  // Live match remains isolated & uncached even when HISTORY_DB is bound
  const live = await intentOf('What is the current score of this match?', true, true);
  assert.equal(live.intent, 'live_match');
  assert.equal(live.cacheTtlSeconds, 0);
  assert.ok(live.allowedToolNames.includes('getLiveScore'));

  // Without HISTORY_DB bound -> exact Stage P behavior preserved
  const noHist = await intentOf('Who has the most centuries in IPL history?', false, false);
  assert.equal(noHist.intent, 'historical_records');
  assert.deepEqual(noHist.allowedToolNames, []);

  // Tool execution against full HISTORY_DB
  const tCareer = await (await mf.dispatchFetch('https://api.krikbuzz.live/__h/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'getHistoricalPlayerStats', args: { playerQuery: 'Virat Kohli', scope: 'INTL', format: 'T20I' } }),
  })).json();
  assert.equal(tCareer.data.career[0].runs, 3963);
  assert.equal(tCareer.data.isComplete, true);

  const tRec = await (await mf.dispatchFetch('https://api.krikbuzz.live/__h/tool', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'getHistoricalRecords', args: { competition: 'IPL', gender: 'male', metric: 'wickets', limit: 5 } }),
  })).json();
  assert.equal(tRec.data.records[0].playerName, 'JJ Bumrah');
  assert.equal(tRec.data.records[0].value, 187);

  // Tool execution against partial DB warns honestly
  const tPartial = await (await mf.dispatchFetch('https://api.krikbuzz.live/__h/tool?__mode=partial', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'getHistoricalSeasonStats', args: { playerQuery: 'Virat Kohli', competition: 'IPL' } }),
  })).json();
  assert.equal(tPartial.data.seasons.length, 0);
  assert.match(tPartial.coverageNote, /EMPTY/i);

  // Tool execution against unbound HISTORY_DB handles gracefully
  const tUnbound = await (await mf.dispatchFetch('https://api.krikbuzz.live/__h/tool?__mode=unbound', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool: 'getHistoricalPlayerStats', args: { playerQuery: 'Virat Kohli' } }),
  })).json();
  assert.equal(tUnbound.data, null);
  assert.match(tUnbound.coverageNote, /not configured/i);
});
