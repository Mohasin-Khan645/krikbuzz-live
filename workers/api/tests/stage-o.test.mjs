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
import {
  parseSeriesDateRange,
  determineCategory,
  normalizeCricketDataMatch,
} from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'providers', 'cricketDataOrgProvider.ts').replace(/\\/g, '/'))};
import { normalizeMatchStatus } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'matchStatus.ts').replace(/\\/g, '/'))};
import { buildToolSummaryFallback } from ${JSON.stringify(path.join(WORKER_ROOT, 'src', 'services', 'aiService.ts').replace(/\\/g, '/'))};

export { MatchRoomDO, CoordinatorDO };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/__o/series-dates') {
      const nowMs = Date.parse('2026-12-28T15:00:00.000Z');
      return Response.json({
        wc2027: parseSeriesDateRange('2027-10-02', 'Nov 21', "ICC Men's Cricket World Cup 2027", nowMs),
        ashes2027: parseSeriesDateRange('2027-06-16', 'Jul 31', 'The Ashes 2027', nowMs),
        womensAshes2027: parseSeriesDateRange('2027-06-24', 'Jul 20', 'Womens Ashes, 2027', nowMs),
        explicitYears: parseSeriesDateRange('2025-11-01', '2025-12-10', 'Winter Tour 2025', nowMs),
        decToJan: parseSeriesDateRange('2026-12-20', 'Jan 15', 'New Year Series 2026-27', nowMs),
        malformed: parseSeriesDateRange('2027-01-10', 'not-a-date', 'Unknown Series', nowMs),
        ambiguousNoStart: parseSeriesDateRange('', 'Nov 21', 'Random Series', nowMs),
        categories: {
          theAshes: determineCategory('test', 'The Ashes 2027'),
          womensAshes: determineCategory('t20', 'Womens Ashes, 2027'),
          clashesNotAshes: determineCategory('t20', 'Domestic Clashes 2027'),
          smashesNotAshes: determineCategory('t20', 'City Smashes Cup 2027'),
          iplLeague: determineCategory('t20', 'IPL 2027'),
          domesticCup: determineCategory('list-a', 'Vijay Hazare Trophy Elite 2026-27'),
          existingOdiPreserved: determineCategory('odi', 'Bilateral Cup 2027'),
        },
      });
    }

    if (url.pathname === '/__o/match-status') {
      const slwAusw = normalizeCricketDataMatch({
        id: 'be888eef-e0b8-49c5-b0f5-807257e312b7',
        name: 'Sri Lanka Women vs Australia Women, 1st ODI, Australia Women tour of Sri Lanka, 2026',
        matchType: 'odi',
        status: 'Match reduced to 45 overs due to rain - Australia Women opt to bowl',
        venue: 'Rangiri Dambulla International Stadium, Dambulla',
        teams: ['Sri Lanka Women', 'Australia Women'],
        score: [{ r: 92, w: 5, o: 21, inning: 'Sri Lanka Women Innings 1' }],
        matchStarted: false,
        matchEnded: false,
      });
      return Response.json({
        slwAuswStatus: slwAusw?.status,
        activeMissingFlag: normalizeMatchStatus({ statusText: 'In progress', hasActiveScore: true }),
        activeFalseFlag: normalizeMatchStatus({ statusText: 'Rain delay', matchStarted: false, hasActiveScore: true }),
        upcomingNoScore: normalizeMatchStatus({ statusText: 'Match starts at Dec 29, 01:30 GMT', matchStarted: false, hasActiveScore: false }),
        scheduledWithStaleScore: normalizeMatchStatus({ statusText: 'Match not started', matchStarted: false, hasActiveScore: true }),
        completed: normalizeMatchStatus({ statusText: 'India won by 6 wickets', matchStarted: true, matchEnded: true, hasActiveScore: true }),
        abandoned: normalizeMatchStatus({ statusText: 'Match abandoned due to rain', matchStarted: true, hasActiveScore: true }),
        cancelled: normalizeMatchStatus({ statusText: 'Match cancelled', matchStarted: false }),
        postponed: normalizeMatchStatus({ statusText: 'Match postponed', matchStarted: false }),
        invalidZeroScore: normalizeCricketDataMatch({
          id: 'zero-score',
          name: 'Team A vs Team B, 1st T20',
          matchType: 't20',
          status: '',
          teams: ['Team A', 'Team B'],
          score: [{ r: 0, w: 0, o: 0, inning: 'Team A Innings 1' }],
          matchStarted: false,
          matchEnded: false,
        })?.status,
      });
    }

    if (url.pathname === '/__o/ai-recovery') {
      const mode = url.searchParams.get('mode') || 'empty-after-tools';
      const aiEnv = {
        ...env,
        GEMINI_API_KEY: 'AIzaTestStageOFakeKey123456789012345',
        GEMINI_ENABLED: 'true',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'false',
      };
      let calls = 0;
      const seenBodies = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes('generativelanguage.googleapis.com')) {
          calls += 1;
          const body = JSON.parse(String(init?.body || '{}'));
          seenBodies.push({ hasTools: Array.isArray(body.tools) && body.tools.length > 0 });

          if (mode === 'success-synthesis') {
            if (calls === 1) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'c1', name: 'searchMatches', args: {} } }] } }],
              });
            }
            return Response.json({
              candidates: [{ content: { parts: [{ text: 'Synthesized from tool results cleanly.' }] } }],
            });
          }

          if (mode === 'empty-after-tools') {
            if (calls <= 4) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'c' + calls, name: 'searchMatches', args: { status: 'completed' } } }] } }],
              });
            }
            // Synthesis call also returns empty candidates
            return Response.json({ candidates: [{ content: { parts: [] } }] });
          }

          if (mode === 'provider-error') {
            return new Response('Internal server error', { status: 500 });
          }

          if (mode === 'no-matching-data') {
            if (calls <= 4) {
              return Response.json({
                candidates: [{ content: { parts: [{ functionCall: { id: 'n' + calls, name: 'searchMatches', args: { status: 'live' } } }] } }],
              });
            }
            return Response.json({ candidates: [{ content: { parts: [] } }] });
          }
        }
        return origFetch(input, init);
      };

      try {
        const req = new Request('https://api.krikbuzz.live/api/ai/chat/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: mode === 'no-matching-data' ? 'Which matches are live?' : 'Which match has highest run totals?' }),
        });
        const sseRes = await worker.fetch(req, aiEnv, ctx);
        const sseText = await sseRes.text();
        return Response.json({ calls, seenBodies, sseText });
      } finally {
        globalThis.fetch = origFetch;
      }
    }

    if (url.pathname === '/__o/tool-fallback-malformed') {
      const text = buildToolSummaryFallback([
        { tool: 'getMatchDetails', data: null, error: 'Malformed tool result.' },
        { tool: 'searchMatches', data: [], coverageNote: 'No matches stored.' },
      ]);
      return Response.json({ text });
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
     ) VALUES ('cd-o-1', 'Chhattisgarh vs Rajasthan', 'Vijay Hazare', 'domestic', 'Raipur', 'ODI', 50, 0, 'completed',
       'Chhattisgarh', 'CG', 'CG', 'Rajasthan', 'RAJ', 'RAJ', 'TBD', 'TBD', 'cricketdata', 'o-1',
       '{"sourceType":"CRICKETDATA","scoreSummary":[{"inningLabel":"CG Innings 1","runs":236,"wickets":10,"overs":49.5}]}', ?, ?)`
  ).bind(now, now).run();
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-stage-o-'));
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
      d1Databases: { DB: 'stage-o-d1' },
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
        JWT_SECRET: 'stage-o-strong-secret-key-at-least-32-chars!!',
        ADMIN_PASSWORD: 'StageOStrongPassword!1',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
        GEMINI_ENABLED: 'true',
        GEMINI_TIMEOUT_MS: '10000',
        GEMINI_MAX_OUTPUT_TOKENS: '512',
        GEMINI_SEARCH_GROUNDING_ENABLED: 'false',
        GEMINI_RPM_BUDGET: '20',
        GEMINI_BACKGROUND_RPM_RESERVE: '4',
        GEMINI_MAX_CONCURRENCY: '3',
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

test('Series date normalization infers missing year cleanly and never emits year 2001', async () => {
  const res = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/series-dates')).json();

  assert.equal(res.wc2027.startDate, '2027-10-02T00:00:00.000Z');
  assert.equal(res.wc2027.endDate, '2027-11-21T00:00:00.000Z');
  assert.equal(res.wc2027.status, 'upcoming');

  assert.equal(res.ashes2027.endDate, '2027-07-31T00:00:00.000Z');
  assert.equal(res.ashes2027.status, 'upcoming');

  assert.equal(res.womensAshes2027.endDate, '2027-07-20T00:00:00.000Z');
  assert.equal(res.womensAshes2027.status, 'upcoming');

  assert.equal(res.explicitYears.startDate, '2025-11-01T00:00:00.000Z');
  assert.equal(res.explicitYears.endDate, '2025-12-10T00:00:00.000Z');
  assert.equal(res.explicitYears.status, 'completed');

  // Dec 2026 -> Jan 2027 rolls forward cleanly across year boundary
  assert.equal(res.decToJan.endDate, '2027-01-15T00:00:00.000Z');
  assert.equal(res.decToJan.status, 'live');

  // Malformed or ambiguous dates return undefined instead of year 2001
  assert.equal(res.malformed.endDate, undefined);
  assert.equal(res.ambiguousNoStart.endDate, undefined);
  assert.equal(res.ambiguousNoStart.status, 'upcoming');

  // Ashes word-boundary classification
  assert.equal(res.categories.theAshes, 'international');
  assert.equal(res.categories.womensAshes, 'international');
  assert.equal(res.categories.clashesNotAshes, 'domestic');
  assert.equal(res.categories.smashesNotAshes, 'domestic');
  assert.equal(res.categories.iplLeague, 'league');
  assert.equal(res.categories.domesticCup, 'domestic');
  assert.equal(res.categories.existingOdiPreserved, 'international');
});

test('Match status precedence promotes active innings over missing/false matchStarted while preserving scheduled & terminal states', async () => {
  const res = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/match-status')).json();
  assert.equal(res.slwAuswStatus, 'live');
  assert.equal(res.activeMissingFlag, 'live');
  assert.equal(res.activeFalseFlag, 'live');
  assert.equal(res.upcomingNoScore, 'upcoming');
  assert.equal(res.scheduledWithStaleScore, 'upcoming');
  assert.equal(res.completed, 'completed');
  assert.equal(res.abandoned, 'abandoned');
  assert.equal(res.cancelled, 'cancelled');
  assert.equal(res.postponed, 'postponed');
  assert.equal(res.invalidZeroScore, 'upcoming');
});

test('Gemini AI recovers cleanly from empty synthesis after bounded tool calls without inventing data', async () => {
  // 1. Successful synthesis
  const okRes = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/ai-recovery?mode=success-synthesis')).json();
  assert.equal(okRes.calls, 2);
  assert.match(okRes.sseText, /Synthesized from tool results cleanly/);
  assert.doesNotMatch(okRes.sseText, /event: error/);

  // 2. Empty response after bounded 2 tool rounds (Stage P) -> 1 synthesis attempt (total 3) without tools, then verified fallback
  const emptyRes = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/ai-recovery?mode=empty-after-tools')).json();
  assert.equal(emptyRes.calls, 3);
  assert.equal(emptyRes.seenBodies[2].hasTools, false, 'Synthesis call must omit tool declarations');
  assert.match(emptyRes.sseText, /event: delta/);
  assert.match(emptyRes.sseText, /Chhattisgarh vs Rajasthan/);
  assert.doesNotMatch(emptyRes.sseText, /Empty model response/);
  assert.doesNotMatch(emptyRes.sseText, /event: error/);

  // 3. No matching database data -> honest empty note
  const noDataRes = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/ai-recovery?mode=no-matching-data')).json();
  assert.match(noDataRes.sseText, /No matching stored matches/);
  assert.doesNotMatch(noDataRes.sseText, /event: error/);

  // 4. Provider error -> honest error event
  const errRes = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/ai-recovery?mode=provider-error')).json();
  assert.match(errRes.sseText, /event: error/);

  // 5. Malformed tool result handled safely
  const malRes = await (await mf.dispatchFetch('https://api.krikbuzz.live/__o/tool-fallback-malformed')).json();
  assert.match(malRes.text, /Malformed tool result/);
  assert.match(malRes.text, /No matches stored/);
});

test('Frontend MatchCentrePage restricts simulator wording strictly to simulated demo matches', () => {
  const src = fs.readFileSync(path.resolve(WORKER_ROOT, '..', '..', 'frontend', 'src', 'pages', 'MatchCentrePage.tsx'), 'utf8');
  assert.match(src, /match\.isDemo \|\| match\.sourceType === 'SIMULATED_DEMO'/);
  assert.match(src, /Live ball-by-ball commentary is not available from the data provider for this match/);
  assert.match(src, /Deliveries will stream in automatically as the simulator runs/);
});
