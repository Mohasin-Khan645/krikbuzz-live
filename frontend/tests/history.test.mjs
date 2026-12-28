import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(FRONTEND_ROOT, 'node_modules/esbuild/lib/main.js'));

let tmpDir;
let mod;

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-fe-history-'));
  const entry = path.join(tmpDir, 'entry.tsx');
  const out = path.join(tmpDir, 'bundle.mjs');

  fs.writeFileSync(
    entry,
    `
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from ${JSON.stringify(path.join(FRONTEND_ROOT, 'src/lib/api.ts').replace(/\\/g, '/'))};
import * as historyApi from ${JSON.stringify(path.join(FRONTEND_ROOT, 'src/lib/historyApi.ts').replace(/\\/g, '/'))};
import {
  HistoryStatusBanner,
  HistoryUnavailablePanel,
  HistoryErrorPanel,
  HistoryPaginationBar,
} from ${JSON.stringify(path.join(FRONTEND_ROOT, 'src/components/history/HistoryStatePanels.tsx').replace(/\\/g, '/'))};
import { HistoryPage } from ${JSON.stringify(path.join(FRONTEND_ROOT, 'src/pages/HistoryPage.tsx').replace(/\\/g, '/'))};
import { HistoryPlayerPage } from ${JSON.stringify(path.join(FRONTEND_ROOT, 'src/pages/HistoryPlayerPage.tsx').replace(/\\/g, '/'))};
import { Routes, Route } from 'react-router-dom';

export { ApiError, historyApi };

export function renderStatusBanner(status) {
  return renderToStaticMarkup(React.createElement(HistoryStatusBanner, { status }));
}

export function renderUnavailable(message) {
  return renderToStaticMarkup(React.createElement(HistoryUnavailablePanel, { message }));
}

export function renderError(err) {
  return renderToStaticMarkup(React.createElement(HistoryErrorPanel, { error: err }));
}

export function renderPagination(props) {
  return renderToStaticMarkup(React.createElement(HistoryPaginationBar, props));
}

export function renderHistoryPage({ initialPath = '/history', seedCache = [] } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  for (const [key, data] of seedCache) {
    qc.setQueryData(key, data);
  }
  try {
    return renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(
          StaticRouter,
          { location: initialPath },
          React.createElement(
            Routes,
            null,
            React.createElement(Route, { path: '/history', element: React.createElement(HistoryPage) }),
            React.createElement(Route, { path: '/history/players/:id', element: React.createElement(HistoryPlayerPage) })
          )
        )
      )
    );
  } finally {
    qc.clear();
  }
}
`,
    'utf8'
  );

  // Polyfill minimal window/localStorage for Zustand authStore/themeStore import in Node SSR
  globalThis.localStorage ??= {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  };
  globalThis.window ??= {
    location: { protocol: 'http:', host: 'localhost:5173' },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };

  await esbuild.build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    nodePaths: [path.join(FRONTEND_ROOT, 'node_modules')],
    format: 'esm',
    platform: 'node',
    target: 'node20',
    define: {
      'import.meta.env.VITE_API_BASE_URL': JSON.stringify(''),
      'import.meta.env.VITE_WS_BASE_URL': JSON.stringify(''),
    },
    banner: {
      js: `import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);`,
    },
  });

  mod = await import(pathToFileURL(out).href);
});

after(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

const COMPLETE_STATUS = {
  available: true,
  datasetName: 'cricsheet-historical',
  datasetVersion: '2026-12-28-t20i-fix',
  license: 'ODC-By 1.0',
  attribution: 'Historical cricket match data provided by Cricsheet (https://cricsheet.org/) under ODC-By 1.0.',
  coverageFrom: '2001-12-19',
  coverageTo: '2026-12-21',
  importedAt: '2026-12-28T00:00:00.000Z',
  isComplete: true,
  tables: {
    hist_players: true,
    hist_career_stats: true,
    hist_season_stats: true,
    hist_competition_records: true,
    hist_metadata: true,
  },
  coverageNote: 'Cricsheet historical archive (2001-12-19 to 2026-12-21, ODC-By 1.0).',
};

const PARTIAL_STATUS = {
  ...COMPLETE_STATUS,
  datasetName: null,
  datasetVersion: null,
  license: null,
  attribution: null,
  coverageFrom: null,
  coverageTo: null,
  isComplete: false,
  tables: {
    hist_players: true,
    hist_career_stats: true,
    hist_season_stats: false,
    hist_competition_records: false,
    hist_metadata: false,
  },
  coverageNote: 'Historical dataset import is INCOMPLETE (some tables are empty or partially populated).',
};

test('historyApi builds correct URLs, clamps pagination, handles all 9 endpoints & formats stats cleanly', async () => {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const api = mod.historyApi;
    await api.getHistoryStatus();
    await api.searchHistoryPlayers({ q: 'Kohli', country: 'India', format: 'T20I', limit: 999, offset: -5 });
    await api.getHistoryPlayer('ba607b88');
    await api.getHistoryPlayerCareer('ba607b88', { scope: 'INTL', format: 'T20I', gender: 'male' });
    await api.getHistoryPlayerSeasons('ba607b88', { competition: 'IPL', seasonYear: 2024, limit: 15, offset: 0 });
    await api.getHistoryRecords({ competition: 'IPL', gender: 'male', metric: 'runs', limit: 10, offset: 0 });
    await api.getHistoryLeaderboard('batting', { scope: 'IPL', format: 'T20', gender: 'male', limit: 10, offset: 0 });
    await api.getHistoryLeaderboard('bowling', { competition: 'IPL', format: 'T20', seasonYear: 2024, gender: 'male', limit: 10, offset: 0 });
    await api.compareHistoryPlayers({ playerA: 'Virat Kohli', playerB: 'Rohit Sharma', scope: 'IPL', format: 'T20', gender: 'male' });

    assert.equal(calls[0], '/api/history/status');
    assert.equal(calls[1], '/api/history/players?q=Kohli&country=India&format=T20I&limit=50&offset=0');
    assert.equal(calls[2], '/api/history/players/ba607b88');
    assert.equal(calls[3], '/api/history/players/ba607b88/career?format=T20I&scope=INTL&gender=male');
    assert.equal(calls[4], '/api/history/players/ba607b88/seasons?format=T20&competition=IPL&seasonYear=2024&limit=15&offset=0'.replace('format=T20&', ''));
    assert.equal(calls[5], '/api/history/records?competition=IPL&gender=male&metric=runs&limit=10&offset=0');
    assert.equal(calls[6], '/api/history/leaderboards/batting?scope=IPL&format=T20&gender=male&limit=10&offset=0');
    assert.equal(calls[7], '/api/history/leaderboards/bowling?format=T20&competition=IPL&seasonYear=2024&gender=male&limit=10&offset=0');
    assert.equal(calls[8], '/api/history/compare?playerA=Virat+Kohli&playerB=Rohit+Sharma&format=T20&scope=IPL&gender=male');

    assert.equal(api.formatDecimal(48.3333), '48.33');
    assert.equal(api.formatDecimal(null), '—');
    assert.equal(api.formatOversFromBalls(19), '3.1');
    assert.equal(api.formatScopeLabel('INTL'), 'International');
    assert.equal(api.formatMetricLabel('five_fers'), '5-Wicket Hauls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('error classification and retry rules handle 400, 404, 503, and network errors accurately', () => {
  const { classifyHistoryError, shouldRetryHistoryQuery } = mod.historyApi;

  const e503 = new mod.ApiError(503, 'Historical cricket database is not configured');
  assert.equal(classifyHistoryError(e503).kind, 'unavailable_503');
  assert.equal(shouldRetryHistoryQuery(0, e503), false);

  const e404 = new mod.ApiError(404, 'Historical player not found');
  assert.equal(classifyHistoryError(e404).kind, 'not_found_404');
  assert.equal(shouldRetryHistoryQuery(0, e404), false);

  const e400 = new mod.ApiError(400, 'Validation failed');
  assert.equal(classifyHistoryError(e400).kind, 'bad_request_400');
  assert.equal(shouldRetryHistoryQuery(0, e400), false);

  const eNet = new TypeError('Failed to fetch');
  assert.equal(classifyHistoryError(eNet).kind, 'network');
  assert.equal(shouldRetryHistoryQuery(0, eNet), true);
  assert.equal(shouldRetryHistoryQuery(1, eNet), false);
});

test('status banner, unavailable, error, and pagination components render accurately', () => {
  const completeHtml = mod.renderStatusBanner(COMPLETE_STATUS);
  assert.match(completeHtml, /Complete Archive/);
  assert.match(completeHtml, /2001-12-19/);
  assert.match(completeHtml, /2026-12-21/);
  assert.match(completeHtml, /ODC-By 1\.0/);

  const partialHtml = mod.renderStatusBanner(PARTIAL_STATUS);
  assert.match(partialHtml, /Import Incomplete/);
  assert.match(partialHtml, /Seasons: Empty/);
  assert.match(partialHtml, /Records: Empty/);

  const unavailHtml = mod.renderError(new mod.ApiError(503, 'not configured'));
  assert.match(unavailHtml, /Historical Archive Unavailable/);
  assert.match(unavailHtml, /not currently connected/);

  const err404Html = mod.renderError(new mod.ApiError(404, 'Historical player not found'));
  assert.match(err404Html, /Historical player not found/);

  const pgHtml = mod.renderPagination({
    offset: 0,
    limit: 20,
    count: 20,
    hasMore: true,
    onPrev: () => {},
    onNext: () => {},
  });
  assert.match(pgHtml, /Showing 1–20/);
  assert.match(pgHtml, /disabled=""[^>]*>Previous/);
});

test('HistoryPage and HistoryPlayerPage render complete, partial, search, and profile states honestly', () => {
  // HistoryPage with complete status + player results + pagination
  const pageHtml = mod.renderHistoryPage({
    initialPath: '/history',
    seedCache: [
      [['history', 'status'], COMPLETE_STATUS],
      [
        ['history', 'players', '', '', '', 0],
        {
          players: [
            { id: 'ba607b88', name: 'V Kohli', normalizedName: 'v kohli', country: 'India', formats: ['ODI', 'T20I', 'Test', 'T20'] },
          ],
          pagination: { limit: 20, offset: 0, count: 1, hasMore: false },
          meta: COMPLETE_STATUS,
        },
      ],
    ],
  });
  assert.match(pageHtml, /Cricket History/);
  assert.match(pageHtml, /V Kohli/);
  assert.match(pageHtml, /India/);
  assert.match(pageHtml, /Complete Archive/);
  assert.match(pageHtml, /Leaderboards/);
  assert.match(pageHtml, /Records/);
  assert.match(pageHtml, /Compare/);

  // HistoryPage with partial remote-equivalent status
  const partialPageHtml = mod.renderHistoryPage({
    initialPath: '/history',
    seedCache: [[['history', 'status'], PARTIAL_STATUS]],
  });
  assert.match(partialPageHtml, /Import Incomplete/);
  assert.match(partialPageHtml, /Seasons: Empty/);

  // HistoryPlayerPage with complete career & partial (empty seasons) state
  const playerHtml = mod.renderHistoryPage({
    initialPath: '/history/players/ba607b88',
    seedCache: [
      [
        ['history', 'player', 'ba607b88'],
        {
          player: { id: 'ba607b88', name: 'V Kohli', normalizedName: 'v kohli', country: 'India', formats: ['ODI', 'T20I', 'Test', 'T20'] },
          career: [
            {
              playerId: 'ba607b88',
              format: 'T20I',
              competitionScope: 'INTL',
              gender: 'male',
              matches: 118,
              innings: 112,
              notOuts: 30,
              dismissals: 82,
              runs: 3963,
              ballsFaced: 2915,
              highScore: 94,
              highScoreNotOut: true,
              highScoreDisplay: '94*',
              hundreds: 0,
              fifties: 37,
              fours: 348,
              sixes: 115,
              ducks: 5,
              battingAvg: 48.33,
              strikeRate: 135.95,
              bowlInnings: 13,
              legalBalls: 152,
              runsConceded: 204,
              wickets: 4,
              fourFers: 0,
              fiveFers: 0,
              bestBowlingWkts: 1,
              bestBowlingRuns: 13,
              bestBowlingDisplay: '1/13',
              bowlingAvg: 51,
              economy: 8.05,
              bowlingSr: 38,
            },
          ],
          meta: PARTIAL_STATUS,
        },
      ],
    ],
  });
  assert.match(playerHtml, /V Kohli/);
  assert.match(playerHtml, /3963/);
  assert.match(playerHtml, /48\.33/);
  assert.match(playerHtml, /94\*/);
  assert.match(playerHtml, /Season statistics not yet populated/);
  assert.match(playerHtml, /Historical Data • Not Live Match/);
});

test('History routes and nav exist cleanly with zero polling loops', () => {
  const appSrc = fs.readFileSync(path.join(FRONTEND_ROOT, 'src/App.tsx'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(FRONTEND_ROOT, 'src/components/layout/AppShell.tsx'), 'utf8');
  const histPageSrc = fs.readFileSync(path.join(FRONTEND_ROOT, 'src/pages/HistoryPage.tsx'), 'utf8');
  const playerPageSrc = fs.readFileSync(path.join(FRONTEND_ROOT, 'src/pages/HistoryPlayerPage.tsx'), 'utf8');

  assert.match(appSrc, /path="\/history"/);
  assert.match(appSrc, /path="\/history\/players\/:id"/);
  assert.match(shellSrc, /to: '\/history', label: 'History'/);
  assert.doesNotMatch(histPageSrc, /refetchInterval/);
  assert.doesNotMatch(playerPageSrc, /refetchInterval/);
  assert.doesNotMatch(histPageSrc, /useMatchSocket/);
  assert.doesNotMatch(playerPageSrc, /useMatchSocket/);
});
