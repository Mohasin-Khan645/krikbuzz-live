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

let tmpDir;
let mf;

const HARNESS = `
import worker, { MatchRoomDO, CoordinatorDO } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'index.ts').replace(/\\/g, '/'))};
import { classifyCricketIntent } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'aiIntentRouter.ts').replace(/\\/g, '/'))};
import { askCricketAI } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'aiService.ts').replace(/\\/g, '/'))};
import { CRICKET_TOOL_DECLARATIONS } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'cricketTools.ts').replace(/\\/g, '/'))};
import { recordAiOutcome } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'utils', 'coordinator.ts').replace(/\\/g, '/'))};
import { cacheClear } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'utils', 'cache.ts').replace(/\\/g, '/'))};

export { MatchRoomDO, CoordinatorDO };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/__p/intents') {
      const queries = [
        { q: 'Who scored the most runs in international cricket in 2026?' },
        { q: 'Who has the most centuries in IPL history?' },
        { q: 'Who is leading the current live match?', matchId: 'p-live' },
        { q: 'Compare Virat Kohli and Rohit Sharma.' },
        { q: 'What are the results of a completed match?' },
        { q: 'Explain the Duckworth-Lewis-Stern method.' },
        { q: 'score?' },
      ];
      const allToolBytes = JSON.stringify(CRICKET_TOOL_DECLARATIONS).length;
      const results = queries.map(({ q, matchId }) => {
        const plan = classifyCricketIntent(q, { hasActiveMatchId: Boolean(matchId) });
        return {
          q,
          intent: plan.intent,
          allowedToolNames: plan.allowedToolNames,
          maxToolRounds: plan.maxToolRounds,
          needsExternalResearch: plan.needsExternalResearch,
          cacheTtlSeconds: plan.cacheTtlSeconds,
          toolSchemaBytes: JSON.stringify(plan.allowedTools).length,
          allToolBytes,
        };
      });
      return Response.json({ allToolBytes, results });
    }

    if (url.pathname === '/__p/run-ai') {
      const body = await request.json();
      if (body.clearCache) cacheClear();
      if (body.setGroundingCooldown) {
        await recordAiOutcome(env, {
          category: 'ask_ai',
          ok: false,
          searchGroundingQuotaHit: true,
          searchGroundingError: 'RESOURCE_EXHAUSTED',
          retryAfterSeconds: 60,
        });
      }

      const aiEnv = {
        ...env,
        GEMINI_API_KEY: 'AIzaTestStagePFakeKey123456789012345',
        GEMINI_ENABLED: 'true',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_SEARCH_GROUNDING_ENABLED: body.searchEnabled === false ? 'false' : 'true',
      };

      const seenTools = [];
      let geminiRound = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes('generativelanguage.googleapis.com')) {
          geminiRound += 1;
          const reqBody = JSON.parse(String(init?.body || '{}'));
          const decls = reqBody.tools?.[0]?.function_declarations ?? [];
          seenTools.push(decls.map((d) => d.name));

          if (body.scenario === 'provider-error') {
            return new Response('Upstream unavailable', { status: 503 });
          }

          if (body.scenario === 'duplicate-and-parallel') {
            if (geminiRound === 1) {
              return Response.json({
                candidates: [{
                  content: {
                    parts: [
                      { functionCall: { id: 'a', name: 'getLiveScore', args: { matchId: 'p-live' } } },
                      { functionCall: { id: 'b', name: 'getLiveScore', args: { matchId: 'p-live' } } },
                      { functionCall: { id: 'c', name: 'getMatchDetails', args: { matchId: 'p-live' } } },
                    ],
                  },
                }],
              });
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'IND are 120/2 (14.0 ov) in p-live.' }] } }],
            });
          }

          if (body.scenario === 'empty-response') {
            return Response.json({ candidates: [{ content: { parts: [] } }] });
          }

          if (body.scenario === 'rules') {
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'DLS adjusts targets in rain-affected limited-overs cricket.' }] } }],
            });
          }

          if (body.scenario === 'completed-match') {
            if (geminiRound === 1) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'r1', name: 'searchMatches', args: { status: 'completed' } } }] } }],
              });
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'Australia won by 6 wickets.' }] } }],
            });
          }

          if (body.scenario === 'no-records') {
            if (geminiRound === 1) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'z1', name: 'searchMatches', args: { status: 'upcoming', team: 'XYZ' } } }] } }],
              });
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'No matching records found in Krikbuzz D1.' }] } }],
            });
          }

          if (body.scenario === 'compare-players') {
            if (geminiRound === 1) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'cp1', name: 'comparePlayers', args: { playerA: 'Virat Kohli', playerB: 'Rohit Sharma' } } }] } }],
              });
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'No local deliveries found for Virat Kohli or Rohit Sharma in Krikbuzz D1.' }] } }],
            });
          }

          return Response.json({
            candidates: [{ content: { parts: [{ text: 'Verified cricket response.' }] } }],
          });
        }
        return origFetch(input, init);
      };

      try {
        let metrics = null;
        const result = await askCricketAI(aiEnv, {
          prompt: body.prompt,
          matchId: body.matchId,
          onMetrics: (m) => { metrics = m; },
        });
        return Response.json({ result, metrics, seenTools });
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    return worker.fetch(request, env, ctx);
  },
};
`;

async function seed(instance) {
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
       toss_winner, toss_decision, provider_name, provider_id, metadata, created_at, updated_at
     ) VALUES ('p-live', 'India vs Australia', 'Test Series', 'international', 'MCG', 'T20', 20, 0, 'live',
       'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'IND', 'bat', 'cricketdata', 'p1',
       '{"sourceType":"CRICKETDATA","scoreSummary":[{"inningLabel":"India Innings 1","runs":120,"wickets":2,"overs":14}]}', ?, ?)`
  ).bind(now, now).run();
  await db.prepare(
    `INSERT OR IGNORE INTO matches (
       id, title, series_name, category, venue, format, overs_limit, is_demo, status,
       result_text, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
       toss_winner, toss_decision, provider_name, provider_id, metadata, created_at, updated_at
     ) VALUES ('p-done', 'Australia vs England', 'Ashes', 'international', 'SCG', 'ODI', 50, 0, 'completed',
       'Australia won by 6 wickets', 'Australia', 'AUS', 'AU', 'England', 'ENG', 'EN', 'ENG', 'bat', 'cricketdata', 'p2',
       '{"sourceType":"CRICKETDATA"}', ?, ?)`
  ).bind(now, now).run();
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-p-'));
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
      d1Databases: { DB: 'stage-p-d1' },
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
        JWT_SECRET: 'stage-p-strong-secret-key-at-least-32-chars!!',
        ADMIN_PASSWORD: 'StagePStrongPassword!1',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_ENABLED: 'true',
        GEMINI_TIMEOUT_MS: '10000',
        GEMINI_MAX_OUTPUT_TOKENS: '512',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'true',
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
  await seed(mf);
});

after(async () => {
  if (mf) await mf.dispose();
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function runAi(body) {
  const res = await mf.dispatchFetch('https://api.krikbuzz.live/__p/run-ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

test('Deterministic intent router scopes tools accurately and cuts schema payload bytes', async () => {
  const data = await (await mf.dispatchFetch('https://api.krikbuzz.live/__p/intents')).json();
  const byQ = new Map(data.results.map((r) => [r.q, r]));

  assert.equal(byQ.get('Who scored the most runs in international cricket in 2026?').intent, 'season_stats');
  assert.equal(byQ.get('Who has the most centuries in IPL history?').intent, 'historical_records');
  assert.deepEqual(byQ.get('Who has the most centuries in IPL history?').allowedToolNames, []);

  assert.equal(byQ.get('Who is leading the current live match?').intent, 'live_match');
  assert.equal(byQ.get('Who is leading the current live match?').cacheTtlSeconds, 0);

  assert.equal(byQ.get('Compare Virat Kohli and Rohit Sharma.').intent, 'player_stats');
  assert.deepEqual(byQ.get('Compare Virat Kohli and Rohit Sharma.').allowedToolNames, ['comparePlayers']);

  assert.equal(byQ.get('What are the results of a completed match?').intent, 'match_results');

  assert.equal(byQ.get('Explain the Duckworth-Lewis-Stern method.').intent, 'rules_general');
  assert.deepEqual(byQ.get('Explain the Duckworth-Lewis-Stern method.').allowedToolNames, []);

  assert.equal(byQ.get('score?').intent, 'ambiguous_insufficient');

  const avgScopedBytes = data.results.reduce((s, r) => s + r.toolSchemaBytes, 0) / data.results.length;
  console.log('STAGE_P_SCHEMA_BYTES:', JSON.stringify({ baselineAll13Bytes: data.allToolBytes, avgScopedBytes: Math.round(avgScopedBytes), reductionPct: Math.round((1 - avgScopedBytes / data.allToolBytes) * 100) }));
  assert.ok(avgScopedBytes < data.allToolBytes * 0.35, 'Expected >65% tool schema byte reduction');
});

test('All 10 Stage P scenarios: dedup, parallel tools, caching, historical honesty, errors & ambiguity', async () => {
  // #3 Live match with duplicate + parallel tool calls -> deduplicated, NOT cached
  const live1 = await runAi({ prompt: 'Who is leading the current live match?', matchId: 'p-live', scenario: 'duplicate-and-parallel', clearCache: true });
  assert.equal(live1.metrics.intent, 'live_match');
  assert.equal(live1.metrics.toolCalls, 2); // getLiveScore executed once + getMatchDetails once
  assert.equal(live1.metrics.dedupedToolCalls, 1); // duplicate getLiveScore reused!
  assert.equal(live1.metrics.cacheHit, false);

  const live2 = await runAi({ prompt: 'Who is leading the current live match?', matchId: 'p-live', scenario: 'duplicate-and-parallel' });
  assert.equal(live2.metrics.cacheHit, false, 'Live match answers must never be cached');

  // #6 Rules question -> 0 tool calls, 1 Gemini call, 2nd call hits cache (0 Gemini calls!)
  const rules1 = await runAi({ prompt: 'Explain the Duckworth-Lewis-Stern method.', scenario: 'rules' });
  assert.equal(rules1.metrics.geminiCalls, 1);
  assert.equal(rules1.metrics.toolCalls, 0);
  assert.deepEqual(rules1.seenTools, [[]]);
  const rules2 = await runAi({ prompt: 'Explain the Duckworth-Lewis-Stern method.', scenario: 'rules' });
  assert.equal(rules2.metrics.cacheHit, true);
  assert.equal(rules2.metrics.geminiCalls, 0);

  // #10 Ambiguous question -> 0 Gemini calls, 0 tool calls, clarifying prompt
  const ambig = await runAi({ prompt: 'score?', scenario: 'rules' });
  assert.equal(ambig.metrics.intent, 'ambiguous_insufficient');
  assert.equal(ambig.metrics.geminiCalls, 0);
  assert.equal(ambig.metrics.toolCalls, 0);
  assert.match(ambig.result.answer, /specify/i);

  // #5 Completed match results
  const comp = await runAi({ prompt: 'What are the results of a completed match?', scenario: 'completed-match' });
  assert.equal(comp.metrics.intent, 'match_results');
  assert.match(comp.result.answer, /Australia won by 6 wickets/);

  // #7 No matching records
  const none = await runAi({ prompt: 'What upcoming matches for XYZ?', scenario: 'no-records' });
  assert.match(none.result.answer, /No matching records/i);

  // #4 Compare players (only comparePlayers tool sent!)
  const cmp = await runAi({ prompt: 'Compare Virat Kohli and Rohit Sharma.', scenario: 'compare-players', searchEnabled: false });
  assert.equal(cmp.metrics.intent, 'player_stats');
  assert.deepEqual(cmp.seenTools[0], ['comparePlayers']);
  assert.equal(cmp.result.groundingStatus, 'quota_unavailable');

  // #2 Historical IPL question under grounding cooldown -> 0 Gemini calls, 0 DB calls, honest refusal
  const ipl = await runAi({ prompt: 'Who has the most centuries in IPL history?', setGroundingCooldown: true });
  assert.equal(ipl.metrics.intent, 'historical_records');
  assert.equal(ipl.metrics.geminiCalls, 0);
  assert.equal(ipl.metrics.toolCalls, 0);
  assert.equal(ipl.result.groundingStatus, 'quota_unavailable');
  assert.match(ipl.result.answer, /not stored in the Krikbuzz database/i);

  // #1 2026 international runs under grounding cooldown -> honest caveat, no Search 429 retry wasted
  const yr2026 = await runAi({ prompt: 'Who scored the most runs in international cricket in 2026?', scenario: 'no-records' });
  assert.equal(yr2026.metrics.intent, 'season_stats');
  assert.equal(yr2026.result.groundingStatus, 'quota_unavailable');

  // #8 Empty Gemini response with no tool data -> clean error contract
  const empty = await runAi({ prompt: 'Explain reverse swing in cricket.', scenario: 'empty-response' });
  assert.equal(empty.result.groundingStatus, 'error');
  assert.equal(empty.result.errorCode, 'provider_error');

  // #9 External provider unavailable (HTTP 503) -> clean bounded failure
  const down = await runAi({ prompt: 'Explain powerplay rules in ODI cricket.', scenario: 'provider-error' });
  assert.equal(down.result.groundingStatus, 'error');
  assert.equal(down.result.errorCode, 'provider_error');

  console.log('STAGE_P_METRICS:', JSON.stringify({
    live1: live1.metrics,
    rules1: rules1.metrics,
    rulesCacheHit: rules2.metrics,
    ambig: ambig.metrics,
    iplFastPath: ipl.metrics,
    compare: cmp.metrics,
  }));
});
