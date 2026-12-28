import { Hono } from 'hono';
import type { AppEnv } from '../types/hono.js';
import {
  assertHistoryDb,
  compareHistoricalPlayers,
  getCompetitionRecords,
  getHistoricalLeaderboard,
  getHistoricalPlayerById,
  getHistoryStatus,
  getPlayerCareerStats,
  getPlayerSeasonStats,
  histCareerQuerySchema,
  histCompareQuerySchema,
  histLeaderboardQuerySchema,
  histPlayerIdSchema,
  histRecordsQuerySchema,
  histSearchQuerySchema,
  histSeasonQuerySchema,
  searchHistoricalPlayers,
} from '../repositories/historyRepository.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import { HttpError } from '../utils/http.js';

export const historyRouter = new Hono<AppEnv>();

const HISTORY_CACHE_TTL_SECONDS = 60;

async function getCachedStatus(db: D1Database) {
  const key = 'history:status';
  const cached = cacheGet<Awaited<ReturnType<typeof getHistoryStatus>>>(key);
  if (cached) return cached;
  const status = await getHistoryStatus(db);
  cacheSet(key, status, HISTORY_CACHE_TTL_SECONDS);
  return status;
}

// Public read-only endpoints for Cricsheet historical cricket statistics.
// Always requires separate `HISTORY_DB` binding (returns 503 if not configured).

historyRouter.get('/history/status', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const status = await getCachedStatus(db);
  return c.json(status);
});

historyRouter.get('/history/players', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const query = histSearchQuerySchema.parse(c.req.query());
  const cacheKey = `history:players:${JSON.stringify(query)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, result] = await Promise.all([
    getCachedStatus(db),
    searchHistoricalPlayers(db, query),
  ]);
  const payload = { ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/players/:id', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const id = histPlayerIdSchema.parse(c.req.param('id'));
  const cacheKey = `history:player:${id}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, player] = await Promise.all([
    getCachedStatus(db),
    getHistoricalPlayerById(db, id),
  ]);
  if (!player) throw new HttpError(404, 'Historical player not found');

  const career = await getPlayerCareerStats(db, id);
  const payload = { player, career, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/players/:id/career', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const id = histPlayerIdSchema.parse(c.req.param('id'));
  const filters = histCareerQuerySchema.parse(c.req.query());
  const cacheKey = `history:career:${id}:${JSON.stringify(filters)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, player] = await Promise.all([
    getCachedStatus(db),
    getHistoricalPlayerById(db, id),
  ]);
  if (!player) throw new HttpError(404, 'Historical player not found');

  const career = await getPlayerCareerStats(db, id, filters);
  const payload = { player, filters, career, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/players/:id/seasons', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const id = histPlayerIdSchema.parse(c.req.param('id'));
  const filters = histSeasonQuerySchema.parse(c.req.query());
  const cacheKey = `history:seasons:${id}:${JSON.stringify(filters)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, player] = await Promise.all([
    getCachedStatus(db),
    getHistoricalPlayerById(db, id),
  ]);
  if (!player) throw new HttpError(404, 'Historical player not found');

  const result = await getPlayerSeasonStats(db, id, filters);
  const payload = { player, filters, ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/records', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const query = histRecordsQuerySchema.parse(c.req.query());
  const cacheKey = `history:records:${JSON.stringify(query)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, result] = await Promise.all([
    getCachedStatus(db),
    getCompetitionRecords(db, query),
  ]);
  const payload = { ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/leaderboards/batting', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const query = histLeaderboardQuerySchema.parse(c.req.query());
  const cacheKey = `history:lb:batting:${JSON.stringify(query)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, result] = await Promise.all([
    getCachedStatus(db),
    getHistoricalLeaderboard(db, 'batting', query),
  ]);
  const payload = { ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/leaderboards/bowling', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const query = histLeaderboardQuerySchema.parse(c.req.query());
  const cacheKey = `history:lb:bowling:${JSON.stringify(query)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, result] = await Promise.all([
    getCachedStatus(db),
    getHistoricalLeaderboard(db, 'bowling', query),
  ]);
  const payload = { ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});

historyRouter.get('/history/compare', async (c) => {
  const db = assertHistoryDb(c.env.HISTORY_DB);
  const query = histCompareQuerySchema.parse(c.req.query());
  const cacheKey = `history:compare:${JSON.stringify(query)}`;
  const cached = cacheGet<Record<string, unknown>>(cacheKey);
  if (cached) return c.json(cached);

  const [status, result] = await Promise.all([
    getCachedStatus(db),
    compareHistoricalPlayers(db, query),
  ]);
  const payload = { ...result, meta: status };
  cacheSet(cacheKey, payload, HISTORY_CACHE_TTL_SECONDS);
  return c.json(payload);
});
