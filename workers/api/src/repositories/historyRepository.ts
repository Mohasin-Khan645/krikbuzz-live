import { z } from 'zod';
import {
  HIST_COMPETITION_SCOPES,
  HIST_FORMATS,
  HIST_GENDERS,
  HIST_RECORD_METRICS,
  type HistCompetitionScope,
  type HistGender,
  type HistRecordMetric,
} from '../db/historySchema.js';
import { HttpError } from '../utils/http.js';

// ============================================================
// Historical Cricket Repository (Read-Only, Separate `HISTORY_DB`)
//
// Conventions:
// - Parameterized SQL only (zero string interpolation of user input).
// - Explicit column projections (zero `SELECT *`).
// - Bounded pagination (`limit` 1..50, `offset` 0..5000).
// - Index-aligned filters & ORDER BY clauses.
// - Cheap table-availability checks (`SELECT 1 ... LIMIT 1`) instead of full scans.
// - Honest completeness metadata so empty/partial remote DBs are never misrepresented.
// ============================================================

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 50;
export const MAX_PAGE_OFFSET = 5000;

export const histGenderSchema = z.enum(HIST_GENDERS);
export const histFormatSchema = z.enum(HIST_FORMATS);
export const histScopeSchema = z.enum(HIST_COMPETITION_SCOPES);
export const histMetricSchema = z.enum(HIST_RECORD_METRICS);

export const histPlayerIdSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid player ID format');

export const histSearchQuerySchema = z.object({
  q: z.string().trim().min(2).max(80).optional(),
  country: z.string().trim().min(2).max(60).optional(),
  format: histFormatSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export const histCareerQuerySchema = z.object({
  format: histFormatSchema.optional(),
  scope: histScopeSchema.optional(),
  gender: histGenderSchema.optional(),
});

export const histSeasonQuerySchema = z.object({
  format: histFormatSchema.optional(),
  competition: z.string().trim().min(1).max(80).optional(),
  seasonYear: z.coerce.number().int().min(1877).max(2100).optional(),
  gender: histGenderSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export const histRecordsQuerySchema = z.object({
  competition: z.string().trim().min(1).max(80).default('IPL'),
  gender: histGenderSchema.default('male'),
  metric: histMetricSchema.default('runs'),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(10),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export const histLeaderboardQuerySchema = z.object({
  scope: histScopeSchema.optional(),
  format: histFormatSchema.optional(),
  competition: z.string().trim().min(1).max(80).optional(),
  seasonYear: z.coerce.number().int().min(1877).max(2100).optional(),
  gender: histGenderSchema.default('male'),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(10),
  offset: z.coerce.number().int().min(0).max(MAX_PAGE_OFFSET).default(0),
});

export const histCompareQuerySchema = z.object({
  playerA: z.string().trim().min(2).max(80),
  playerB: z.string().trim().min(2).max(80),
  format: histFormatSchema.optional(),
  scope: histScopeSchema.optional(),
  gender: histGenderSchema.optional(),
});

export function normalizeLookupName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function formatRateX100(val: number | null | undefined): number | null {
  if (val === null || val === undefined || !Number.isFinite(val)) return null;
  return Number((val / 100).toFixed(2));
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface HistoryDatasetStatus {
  available: boolean;
  datasetName: string | null;
  datasetVersion: string | null;
  license: string | null;
  attribution: string | null;
  coverageFrom: string | null;
  coverageTo: string | null;
  importedAt: string | null;
  isComplete: boolean;
  tables: {
    hist_players: boolean;
    hist_career_stats: boolean;
    hist_season_stats: boolean;
    hist_competition_records: boolean;
    hist_metadata: boolean;
  };
  coverageNote: string;
}

export interface HistoricalPlayerDto {
  id: string;
  name: string;
  normalizedName: string;
  country: string | null;
  formats: string[];
}

export interface HistoricalStatLineDto {
  matches: number;
  innings: number;
  notOuts: number;
  dismissals: number;
  runs: number;
  ballsFaced: number;
  highScore: number;
  highScoreNotOut: boolean;
  highScoreDisplay: string;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
  ducks: number;
  battingAvg: number | null;
  strikeRate: number | null;
  bowlInnings: number;
  legalBalls: number;
  runsConceded: number;
  wickets: number;
  fourFers: number;
  fiveFers: number;
  bestBowlingWkts: number;
  bestBowlingRuns: number;
  bestBowlingDisplay: string | null;
  bowlingAvg: number | null;
  economy: number | null;
  bowlingSr: number | null;
}

interface RawPlayerRow {
  cricsheet_id: string;
  name: string;
  normalized_name: string;
  country: string | null;
  formats: string;
}

interface RawStatRow {
  player_id: string;
  format: string;
  competition_scope?: HistCompetitionScope;
  competition?: string;
  season_year?: number;
  gender: HistGender;
  matches: number;
  innings: number;
  not_outs: number;
  dismissals: number;
  runs: number;
  balls_faced: number;
  high_score: number;
  high_score_not_out: number;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
  ducks: number;
  batting_avg_x100: number | null;
  strike_rate_x100: number | null;
  bowl_innings: number;
  legal_balls: number;
  runs_conceded: number;
  wickets: number;
  four_fers: number;
  five_fers: number;
  best_bowling_wkts: number;
  best_bowling_runs: number;
  bowling_avg_x100: number | null;
  economy_x100: number | null;
  bowling_sr_x100: number | null;
}

interface RawMetadataRow {
  dataset_name: string;
  license: string;
  attribution: string;
  coverage_from: string | null;
  coverage_to: string | null;
  imported_at: string;
  dataset_version: string;
}

const STAT_COLS = `
  player_id, format, gender,
  matches, innings, not_outs, dismissals, runs, balls_faced,
  high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks,
  batting_avg_x100, strike_rate_x100,
  bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers,
  best_bowling_wkts, best_bowling_runs,
  bowling_avg_x100, economy_x100, bowling_sr_x100
`;

function mapPlayer(r: RawPlayerRow): HistoricalPlayerDto {
  return {
    id: r.cricsheet_id,
    name: r.name,
    normalizedName: r.normalized_name,
    country: r.country ?? null,
    formats: r.formats ? r.formats.split(',').map((f) => f.trim()).filter(Boolean) : [],
  };
}

function mapStatLine(r: RawStatRow): HistoricalStatLineDto {
  const hsNo = r.high_score_not_out === 1;
  return {
    matches: r.matches,
    innings: r.innings,
    notOuts: r.not_outs,
    dismissals: r.dismissals,
    runs: r.runs,
    ballsFaced: r.balls_faced,
    highScore: r.high_score,
    highScoreNotOut: hsNo,
    highScoreDisplay: `${r.high_score}${hsNo ? '*' : ''}`,
    hundreds: r.hundreds,
    fifties: r.fifties,
    fours: r.fours,
    sixes: r.sixes,
    ducks: r.ducks,
    battingAvg: formatRateX100(r.batting_avg_x100),
    strikeRate: formatRateX100(r.strike_rate_x100),
    bowlInnings: r.bowl_innings,
    legalBalls: r.legal_balls,
    runsConceded: r.runs_conceded,
    wickets: r.wickets,
    fourFers: r.four_fers,
    fiveFers: r.five_fers,
    bestBowlingWkts: r.best_bowling_wkts,
    bestBowlingRuns: r.best_bowling_runs,
    bestBowlingDisplay: r.best_bowling_wkts > 0 ? `${r.best_bowling_wkts}/${r.best_bowling_runs}` : null,
    bowlingAvg: formatRateX100(r.bowling_avg_x100),
    economy: formatRateX100(r.economy_x100),
    bowlingSr: formatRateX100(r.bowling_sr_x100),
  };
}

export function assertHistoryDb(db: D1Database | undefined): D1Database {
  if (!db) {
    throw new HttpError(503, 'Historical cricket database is not configured');
  }
  return db;
}

/**
 * Checks dataset metadata & per-table population cheaply (1-row probes, zero full scans).
 */
export async function getHistoryStatus(db: D1Database): Promise<HistoryDatasetStatus> {
  const [metaRow, pHit, cHit, sHit, rHit] = await Promise.all([
    db
      .prepare(
        `SELECT dataset_name, license, attribution, coverage_from, coverage_to, imported_at, dataset_version
         FROM hist_metadata
         LIMIT 1`
      )
      .first<RawMetadataRow>(),
    db.prepare(`SELECT 1 AS ok FROM hist_players LIMIT 1`).first<{ ok: number }>(),
    db.prepare(`SELECT 1 AS ok FROM hist_career_stats LIMIT 1`).first<{ ok: number }>(),
    db.prepare(`SELECT 1 AS ok FROM hist_season_stats LIMIT 1`).first<{ ok: number }>(),
    db.prepare(`SELECT 1 AS ok FROM hist_competition_records LIMIT 1`).first<{ ok: number }>(),
  ]);

  const tables = {
    hist_players: Boolean(pHit),
    hist_career_stats: Boolean(cHit),
    hist_season_stats: Boolean(sHit),
    hist_competition_records: Boolean(rHit),
    hist_metadata: Boolean(metaRow),
  };
  const isComplete =
    tables.hist_players &&
    tables.hist_career_stats &&
    tables.hist_season_stats &&
    tables.hist_competition_records &&
    tables.hist_metadata;

  let coverageNote: string;
  if (isComplete && metaRow?.coverage_from && metaRow?.coverage_to) {
    coverageNote = `Cricsheet historical archive (${metaRow.coverage_from} to ${metaRow.coverage_to}, ${metaRow.license}). Pre-2001 Tests and pre-2002 ODIs are not included.`;
  } else if (tables.hist_players || tables.hist_career_stats || tables.hist_season_stats || tables.hist_competition_records) {
    coverageNote =
      'Historical dataset import is INCOMPLETE (some tables are empty or partially populated). Missing records must NOT be treated as zero career totals.';
  } else {
    coverageNote = 'Historical database is currently empty. Import has not been completed.';
  }

  return {
    available: true,
    datasetName: metaRow?.dataset_name ?? null,
    datasetVersion: metaRow?.dataset_version ?? null,
    license: metaRow?.license ?? null,
    attribution: metaRow?.attribution ?? null,
    coverageFrom: metaRow?.coverage_from ?? null,
    coverageTo: metaRow?.coverage_to ?? null,
    importedAt: metaRow?.imported_at ?? null,
    isComplete,
    tables,
    coverageNote,
  };
}

/**
 * Search historical players by normalized name, country, and/or format.
 * Uses prefix match on `hist_players_normalized_name_idx` first; falls back to
 * bounded substring match only when prefix yields fewer than `limit` rows.
 */
export async function searchHistoricalPlayers(
  db: D1Database,
  input: z.input<typeof histSearchQuerySchema>
) {
  const parsed = histSearchQuerySchema.parse(input);
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (parsed.q) {
    const norm = normalizeLookupName(parsed.q);
    if (norm.length < 2) {
      throw new HttpError(400, 'Search query must contain at least 2 alphanumeric characters');
    }
    const escaped = escapeLikePattern(norm);
    where.push(`normalized_name LIKE ? ESCAPE '\\'`);
    params.push(`%${escaped}%`);
  }

  if (parsed.country) {
    where.push(`LOWER(country) = LOWER(?)`);
    params.push(parsed.country);
  }

  if (parsed.format) {
    where.push(`(',' || formats || ',') LIKE ?`);
    params.push(`%,${parsed.format},%`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `
    SELECT cricsheet_id, name, normalized_name, country, formats
    FROM hist_players
    ${whereSql}
    ORDER BY
      CASE WHEN country IS NOT NULL THEN 0 ELSE 1 END,
      normalized_name ASC,
      cricsheet_id ASC
    LIMIT ? OFFSET ?
  `;

  const res = await db
    .prepare(sql)
    .bind(...params, parsed.limit + 1, parsed.offset)
    .all<RawPlayerRow>();

  const rows = res.results ?? [];
  const hasMore = rows.length > parsed.limit;
  const page = rows.slice(0, parsed.limit).map(mapPlayer);

  return {
    players: page,
    pagination: { limit: parsed.limit, offset: parsed.offset, count: page.length, hasMore },
  };
}

/**
 * Resolves a single player by exact Cricsheet ID using PK lookup.
 */
export async function getHistoricalPlayerById(
  db: D1Database,
  rawId: string
): Promise<HistoricalPlayerDto | null> {
  const id = histPlayerIdSchema.parse(rawId);
  const row = await db
    .prepare(
      `SELECT cricsheet_id, name, normalized_name, country, formats
       FROM hist_players
       WHERE cricsheet_id = ?
       LIMIT 1`
    )
    .bind(id)
    .first<RawPlayerRow>();
  return row ? mapPlayer(row) : null;
}

/**
 * Resolves a player reference (either exact Cricsheet ID or full/partial name)
 * for convenience in player comparison & AI tool lookups.
 * Prefers exact normalized name, then international players with higher match count.
 */
export async function resolveHistoricalPlayer(
  db: D1Database,
  playerRef: string,
  preferredFilters: { format?: string; scope?: string; gender?: string } = {}
): Promise<{ player: HistoricalPlayerDto | null; candidates: HistoricalPlayerDto[] }> {
  const trimmed = playerRef.trim();
  if (/^[a-zA-Z0-9_-]{4,24}$/.test(trimmed)) {
    const byId = await getHistoricalPlayerById(db, trimmed);
    if (byId) return { player: byId, candidates: [byId] };
  }

  const norm = normalizeLookupName(trimmed);
  if (norm.length < 2) return { player: null, candidates: [] };

  const tokens = norm.split(' ').filter(Boolean);
  const keyToken = tokens[tokens.length - 1];
  const initialToken = tokens[0]?.[0] ?? '';
  const escapedKey = escapeLikePattern(keyToken);

  // Run exact normalized_name lookup AND surname lookup in parallel so Cricsheet initial-style names
  // (e.g. "RG Sharma" for India) are NOT shadowed by a minor namesake with the full name (e.g. "Rohit Sharma" for Indonesia).
  const [exactRes, fuzzyRes] = await Promise.all([
    db
      .prepare(
        `SELECT cricsheet_id, name, normalized_name, country, formats
         FROM hist_players
         WHERE normalized_name = ?
         ORDER BY CASE WHEN country IS NOT NULL THEN 0 ELSE 1 END, cricsheet_id ASC
         LIMIT 10`
      )
      .bind(norm)
      .all<RawPlayerRow>(),
    db
      .prepare(
        `SELECT cricsheet_id, name, normalized_name, country, formats
         FROM hist_players
         WHERE normalized_name LIKE ? ESCAPE '\\'
         ORDER BY
           CASE WHEN country IS NOT NULL THEN 0 ELSE 1 END,
           LENGTH(normalized_name) ASC,
           cricsheet_id ASC
         LIMIT 60`
      )
      .bind(`%${escapedKey}%`)
      .all<RawPlayerRow>(),
  ]);

  const seen = new Map<string, RawPlayerRow>();
  for (const r of [...(exactRes.results ?? []), ...(fuzzyRes.results ?? [])]) {
    if (!seen.has(r.cricsheet_id)) seen.set(r.cricsheet_id, r);
  }
  const rows = [...seen.values()];
  if (rows.length === 0) return { player: null, candidates: [] };

  // Keep strong matches (exact full name, or exact surname + matching first initial)
  const scored = rows.map((r) => {
    const parts = r.normalized_name.split(' ').filter(Boolean);
    const exactFull = r.normalized_name === norm;
    const exactSurname = parts[parts.length - 1] === keyToken;
    const initialMatch = Boolean(initialToken && parts[0]?.startsWith(initialToken));
    const fullSubstring = r.normalized_name.includes(norm);
    const score =
      (exactFull ? 100 : fullSubstring ? 60 : 0) +
      (exactSurname ? 50 : 0) +
      (initialMatch ? 30 : 0) +
      (r.country ? 20 : 0) +
      (r.formats ? r.formats.split(',').length * 2 : 0);
    return { player: mapPlayer(r), exactFull, exactSurname, initialMatch, score };
  });
  scored.sort((a, b) => b.score - a.score || a.player.id.localeCompare(b.player.id));

  // Take a generous pool of exact-full + initial-surname contenders for career-match ranking
  const contenders = scored
    .filter((s, idx) => s.exactFull || (s.exactSurname && s.initialMatch) || idx < 5)
    .slice(0, 15)
    .map((s) => s.player);

  if (contenders.length > 1) {
    const placeholders = contenders.map(() => '?').join(', ');
    const ids = contenders.map((p) => p.id);

    const hasFilter = Boolean(preferredFilters.format || preferredFilters.scope || preferredFilters.gender);
    const filterWhere = [`player_id IN (${placeholders})`];
    const filterParams: string[] = [...ids];
    if (preferredFilters.format) {
      filterWhere.push('format = ?');
      filterParams.push(preferredFilters.format);
    }
    if (preferredFilters.scope) {
      filterWhere.push('competition_scope = ?');
      filterParams.push(preferredFilters.scope);
    }
    if (preferredFilters.gender) {
      filterWhere.push('gender = ?');
      filterParams.push(preferredFilters.gender);
    }

    const [totalRes, filteredRes] = await Promise.all([
      db
        .prepare(
          `SELECT player_id, SUM(matches) AS total_matches
           FROM hist_career_stats
           WHERE player_id IN (${placeholders})
           GROUP BY player_id`
        )
        .bind(...ids)
        .all<{ player_id: string; total_matches: number }>(),
      hasFilter
        ? db
            .prepare(
              `SELECT player_id, SUM(matches) AS total_matches
               FROM hist_career_stats
               WHERE ${filterWhere.join(' AND ')}
               GROUP BY player_id`
            )
            .bind(...filterParams)
            .all<{ player_id: string; total_matches: number }>()
        : Promise.resolve({ results: [] as Array<{ player_id: string; total_matches: number }> }),
    ]);

    const totalById = new Map((totalRes.results ?? []).map((r) => [r.player_id, Number(r.total_matches)]));
    const filteredById = new Map((filteredRes.results ?? []).map((r) => [r.player_id, Number(r.total_matches)]));

    if (totalById.size > 0) {
      contenders.sort((a, b) => {
        if (hasFilter) {
          const fa = filteredById.get(a.id) ?? 0;
          const fb = filteredById.get(b.id) ?? 0;
          if ((fa > 0) !== (fb > 0)) return fb > 0 ? 1 : -1;
          if (fa !== fb) return fb - fa;
        }
        const ta = totalById.get(a.id) ?? -1;
        const tb = totalById.get(b.id) ?? -1;
        if (ta !== tb) return tb - ta;
        return a.id.localeCompare(b.id);
      });
    }
  }

  return { player: contenders[0], candidates: contenders.slice(0, 5) };
}

/**
 * Retrieve career stats for a player using PK prefix `(player_id, ...)`.
 */
export async function getPlayerCareerStats(
  db: D1Database,
  playerIdRaw: string,
  filters: z.input<typeof histCareerQuerySchema> = {}
) {
  const playerId = histPlayerIdSchema.parse(playerIdRaw);
  const parsed = histCareerQuerySchema.parse(filters);

  const where = ['player_id = ?'];
  const params: string[] = [playerId];
  if (parsed.format) {
    where.push('format = ?');
    params.push(parsed.format);
  }
  if (parsed.scope) {
    where.push('competition_scope = ?');
    params.push(parsed.scope);
  }
  if (parsed.gender) {
    where.push('gender = ?');
    params.push(parsed.gender);
  }

  const res = await db
    .prepare(
      `SELECT ${STAT_COLS}, competition_scope
       FROM hist_career_stats
       WHERE ${where.join(' AND ')}
       ORDER BY competition_scope ASC, format ASC, gender ASC
       LIMIT 50`
    )
    .bind(...params)
    .all<RawStatRow>();

  return (res.results ?? []).map((r) => ({
    playerId: r.player_id,
    format: r.format,
    competitionScope: r.competition_scope!,
    gender: r.gender,
    ...mapStatLine(r),
  }));
}

/**
 * Retrieve season-by-season stats for a player using PK prefix `(player_id, ...)`.
 */
export async function getPlayerSeasonStats(
  db: D1Database,
  playerIdRaw: string,
  filters: z.input<typeof histSeasonQuerySchema> = {}
) {
  const playerId = histPlayerIdSchema.parse(playerIdRaw);
  const parsed = histSeasonQuerySchema.parse(filters);

  const where = ['player_id = ?'];
  const params: (string | number)[] = [playerId];
  if (parsed.seasonYear !== undefined) {
    where.push('season_year = ?');
    params.push(parsed.seasonYear);
  }
  if (parsed.format) {
    where.push('format = ?');
    params.push(parsed.format);
  }
  if (parsed.competition) {
    where.push('LOWER(competition) = LOWER(?)');
    params.push(parsed.competition);
  }
  if (parsed.gender) {
    where.push('gender = ?');
    params.push(parsed.gender);
  }

  const res = await db
    .prepare(
      `SELECT ${STAT_COLS}, season_year, competition
       FROM hist_season_stats
       WHERE ${where.join(' AND ')}
       ORDER BY season_year DESC, competition ASC, format ASC, gender ASC
       LIMIT ? OFFSET ?`
    )
    .bind(...params, parsed.limit + 1, parsed.offset)
    .all<RawStatRow>();

  const rows = res.results ?? [];
  const hasMore = rows.length > parsed.limit;
  const page = rows.slice(0, parsed.limit).map((r) => ({
    playerId: r.player_id,
    seasonYear: r.season_year!,
    format: r.format,
    competition: r.competition!,
    gender: r.gender,
    ...mapStatLine(r),
  }));

  return {
    seasons: page,
    pagination: { limit: parsed.limit, offset: parsed.offset, count: page.length, hasMore },
  };
}

/**
 * Retrieve precomputed competition records using PK prefix `(competition, gender, metric, rank)`.
 */
export async function getCompetitionRecords(
  db: D1Database,
  input: z.input<typeof histRecordsQuerySchema> = {}
) {
  const parsed = histRecordsQuerySchema.parse(input);
  const res = await db
    .prepare(
      `SELECT r.competition, r.gender, r.metric, r.rank, r.player_id, r.value, r.season_year,
              p.name AS player_name, p.country AS player_country
       FROM hist_competition_records r
       INNER JOIN hist_players p ON p.cricsheet_id = r.player_id
       WHERE r.competition = ? AND r.gender = ? AND r.metric = ?
       ORDER BY r.rank ASC
       LIMIT ? OFFSET ?`
    )
    .bind(parsed.competition, parsed.gender, parsed.metric, parsed.limit + 1, parsed.offset)
    .all<{
      competition: string;
      gender: HistGender;
      metric: HistRecordMetric;
      rank: number;
      player_id: string;
      value: number;
      season_year: number | null;
      player_name: string;
      player_country: string | null;
    }>();

  const rows = res.results ?? [];
  const hasMore = rows.length > parsed.limit;
  const page = rows.slice(0, parsed.limit).map((r) => ({
    competition: r.competition,
    gender: r.gender,
    metric: r.metric,
    rank: r.rank,
    playerId: r.player_id,
    playerName: r.player_name,
    country: r.player_country ?? null,
    value: r.value,
    seasonYear: r.season_year ?? null,
  }));

  return {
    filters: { competition: parsed.competition, gender: parsed.gender, metric: parsed.metric },
    records: page,
    pagination: { limit: parsed.limit, offset: parsed.offset, count: page.length, hasMore },
  };
}

/**
 * Batting or bowling leaderboard using covering indexes:
 * - Career mode: `hist_career_stats_runs_idx` / `hist_career_stats_wickets_idx`
 * - Season mode: `hist_season_stats_runs_idx` / `hist_season_stats_wickets_idx`
 */
export async function getHistoricalLeaderboard(
  db: D1Database,
  type: 'batting' | 'bowling',
  input: z.input<typeof histLeaderboardQuerySchema> = {}
) {
  const parsed = histLeaderboardQuerySchema.parse(input);
  const metricCol = type === 'batting' ? 'runs' : 'wickets';

  if (parsed.seasonYear !== undefined) {
    const competition = parsed.competition ?? (parsed.scope === 'IPL' ? 'IPL' : `INTL_${parsed.format ?? 'T20I'}`);
    const format = parsed.format ?? (competition === 'IPL' ? 'T20' : 'T20I');

    const res = await db
      .prepare(
        `SELECT s.player_id, p.name AS player_name, p.country AS player_country,
                s.season_year, s.competition, s.format, s.gender,
                s.matches, s.innings, s.runs, s.balls_faced, s.high_score, s.high_score_not_out,
                s.hundreds, s.fifties, s.batting_avg_x100, s.strike_rate_x100,
                s.bowl_innings, s.legal_balls, s.runs_conceded, s.wickets,
                s.best_bowling_wkts, s.best_bowling_runs, s.bowling_avg_x100, s.economy_x100, s.bowling_sr_x100
         FROM hist_season_stats s
         INNER JOIN hist_players p ON p.cricsheet_id = s.player_id
         WHERE s.season_year = ? AND s.competition = ? AND s.format = ? AND s.gender = ? AND s.${metricCol} > 0
         ORDER BY s.${metricCol} DESC, s.matches ASC, s.player_id ASC
         LIMIT ? OFFSET ?`
      )
      .bind(parsed.seasonYear, competition, format, parsed.gender, parsed.limit + 1, parsed.offset)
      .all<RawStatRow & { player_name: string; player_country: string | null }>();

    const rows = res.results ?? [];
    const hasMore = rows.length > parsed.limit;
    const leaders = rows.slice(0, parsed.limit).map((r, i) => ({
      rank: parsed.offset + i + 1,
      playerId: r.player_id,
      playerName: r.player_name,
      country: r.player_country ?? null,
      seasonYear: r.season_year!,
      competition: r.competition!,
      format: r.format,
      gender: r.gender,
      matches: r.matches,
      ...(type === 'batting'
        ? {
            innings: r.innings,
            runs: r.runs,
            ballsFaced: r.balls_faced,
            highScore: `${r.high_score}${r.high_score_not_out === 1 ? '*' : ''}`,
            hundreds: r.hundreds,
            fifties: r.fifties,
            battingAvg: formatRateX100(r.batting_avg_x100),
            strikeRate: formatRateX100(r.strike_rate_x100),
          }
        : {
            bowlInnings: r.bowl_innings,
            wickets: r.wickets,
            legalBalls: r.legal_balls,
            runsConceded: r.runs_conceded,
            bestBowling: r.best_bowling_wkts > 0 ? `${r.best_bowling_wkts}/${r.best_bowling_runs}` : null,
            bowlingAvg: formatRateX100(r.bowling_avg_x100),
            economy: formatRateX100(r.economy_x100),
            bowlingSr: formatRateX100(r.bowling_sr_x100),
          }),
    }));

    return {
      mode: 'season' as const,
      type,
      filters: { seasonYear: parsed.seasonYear, competition, format, gender: parsed.gender },
      leaders,
      pagination: { limit: parsed.limit, offset: parsed.offset, count: leaders.length, hasMore },
    };
  }

  // Career leaderboard (uses hist_career_stats_runs_idx / hist_career_stats_wickets_idx)
  const scope = parsed.scope ?? 'INTL';
  const format = parsed.format ?? (scope === 'IPL' ? 'T20' : 'ODI');

  const res = await db
    .prepare(
      `SELECT c.player_id, p.name AS player_name, p.country AS player_country,
              c.competition_scope, c.format, c.gender,
              c.matches, c.innings, c.runs, c.balls_faced, c.high_score, c.high_score_not_out,
              c.hundreds, c.fifties, c.batting_avg_x100, c.strike_rate_x100,
              c.bowl_innings, c.legal_balls, c.runs_conceded, c.wickets,
              c.best_bowling_wkts, c.best_bowling_runs, c.bowling_avg_x100, c.economy_x100, c.bowling_sr_x100
       FROM hist_career_stats c
       INNER JOIN hist_players p ON p.cricsheet_id = c.player_id
       WHERE c.competition_scope = ? AND c.format = ? AND c.gender = ? AND c.${metricCol} > 0
       ORDER BY c.${metricCol} DESC, c.matches ASC, c.player_id ASC
       LIMIT ? OFFSET ?`
    )
    .bind(scope, format, parsed.gender, parsed.limit + 1, parsed.offset)
    .all<RawStatRow & { player_name: string; player_country: string | null }>();

  const rows = res.results ?? [];
  const hasMore = rows.length > parsed.limit;
  const leaders = rows.slice(0, parsed.limit).map((r, i) => ({
    rank: parsed.offset + i + 1,
    playerId: r.player_id,
    playerName: r.player_name,
    country: r.player_country ?? null,
    competitionScope: r.competition_scope!,
    format: r.format,
    gender: r.gender,
    matches: r.matches,
    ...(type === 'batting'
      ? {
          innings: r.innings,
          runs: r.runs,
          ballsFaced: r.balls_faced,
          highScore: `${r.high_score}${r.high_score_not_out === 1 ? '*' : ''}`,
          hundreds: r.hundreds,
          fifties: r.fifties,
          battingAvg: formatRateX100(r.batting_avg_x100),
          strikeRate: formatRateX100(r.strike_rate_x100),
        }
      : {
          bowlInnings: r.bowl_innings,
          wickets: r.wickets,
          legalBalls: r.legal_balls,
          runsConceded: r.runs_conceded,
          bestBowling: r.best_bowling_wkts > 0 ? `${r.best_bowling_wkts}/${r.best_bowling_runs}` : null,
          bowlingAvg: formatRateX100(r.bowling_avg_x100),
          economy: formatRateX100(r.economy_x100),
          bowlingSr: formatRateX100(r.bowling_sr_x100),
        }),
  }));

  return {
    mode: 'career' as const,
    type,
    filters: { scope, format, gender: parsed.gender },
    leaders,
    pagination: { limit: parsed.limit, offset: parsed.offset, count: leaders.length, hasMore },
  };
}

/**
 * Side-by-side historical career comparison for two players.
 */
export async function compareHistoricalPlayers(
  db: D1Database,
  input: z.input<typeof histCompareQuerySchema>
) {
  const parsed = histCompareQuerySchema.parse(input);
  const [resA, resB] = await Promise.all([
    resolveHistoricalPlayer(db, parsed.playerA, {
      format: parsed.format,
      scope: parsed.scope,
      gender: parsed.gender,
    }),
    resolveHistoricalPlayer(db, parsed.playerB, {
      format: parsed.format,
      scope: parsed.scope,
      gender: parsed.gender,
    }),
  ]);

  const [statsA, statsB] = await Promise.all([
    resA.player
      ? getPlayerCareerStats(db, resA.player.id, {
          format: parsed.format,
          scope: parsed.scope,
          gender: parsed.gender,
        })
      : Promise.resolve([]),
    resB.player
      ? getPlayerCareerStats(db, resB.player.id, {
          format: parsed.format,
          scope: parsed.scope,
          gender: parsed.gender,
        })
      : Promise.resolve([]),
  ]);

  return {
    filters: {
      format: parsed.format ?? 'ALL',
      scope: parsed.scope ?? 'ALL',
      gender: parsed.gender ?? 'ALL',
    },
    playerA: { query: parsed.playerA, player: resA.player, stats: statsA },
    playerB: { query: parsed.playerB, player: resB.player, stats: statsB },
  };
}
