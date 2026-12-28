import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';

// ============================================================
// Historical Cricket Database Schema (Separate D1: krikbuzz-history-db)
//
// Design choices:
// - Completely separate from the 17-table live operational DB (`schema.ts`).
// - Pre-aggregated from Cricsheet JSON archives (ODC-By 1.0) so storage stays
//   ~15-25 MB instead of importing ~6M raw ball rows (exceeds D1 Free 500 MB cap).
// - All derived rate/average metrics are stored as nullable INTEGER fixed-point
//   values scaled by 100 (`*_x100`, e.g., 5234 = 52.34) to eliminate IEEE-754
//   floating-point aggregation drift. NULL indicates undefined denominator
//   (e.g., batting average when dismissals = 0).
// - `gender` separates men's and women's records cleanly.
// - `competition_scope` strictly separates 'INTL', 'IPL', 'DOMESTIC_T20', 'OTHER'.
// - `high_score_not_out` preserves whether the career/season high score was `*`.
// ============================================================

export const HIST_GENDERS = ['male', 'female'] as const;
export const HIST_FORMATS = ['Test', 'ODI', 'T20I', 'T20', 'ODM', 'MDM', 'ListA', 'FC', 'Other'] as const;
export const HIST_COMPETITION_SCOPES = ['INTL', 'IPL', 'DOMESTIC_T20', 'OTHER'] as const;
export const HIST_RECORD_METRICS = [
  'runs',
  'wickets',
  'hundreds',
  'fifties',
  'sixes',
  'fours',
  'high_score',
  'five_fers',
] as const;

export type HistGender = (typeof HIST_GENDERS)[number];
export type HistCompetitionScope = (typeof HIST_COMPETITION_SCOPES)[number];
export type HistRecordMetric = (typeof HIST_RECORD_METRICS)[number];

const NOW_ISO_SQL = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

// ============================================================
// 1. hist_players — Canonical player directory keyed by Cricsheet ID
// ============================================================
export const histPlayers = sqliteTable(
  'hist_players',
  {
    cricsheetId: text('cricsheet_id').primaryKey(),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    country: text('country'),
    // Comma-separated canonical sorted formats played (e.g. "ODI,T20I,Test")
    formats: text('formats').notNull().default(''),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    index('hist_players_normalized_name_idx').on(t.normalizedName),
    index('hist_players_country_idx').on(t.country),
  ]
);

// ============================================================
// 2. hist_career_stats — Career aggregates per (player, format, scope, gender)
// ============================================================
export const histCareerStats = sqliteTable(
  'hist_career_stats',
  {
    playerId: text('player_id')
      .notNull()
      .references(() => histPlayers.cricsheetId, { onDelete: 'cascade', onUpdate: 'cascade' }),
    format: text('format').notNull(),
    competitionScope: text('competition_scope', { enum: HIST_COMPETITION_SCOPES }).notNull(),
    gender: text('gender', { enum: HIST_GENDERS }).notNull(),
    matches: integer('matches').notNull().default(0),
    innings: integer('innings').notNull().default(0),
    notOuts: integer('not_outs').notNull().default(0),
    dismissals: integer('dismissals').notNull().default(0),
    runs: integer('runs').notNull().default(0),
    ballsFaced: integer('balls_faced').notNull().default(0),
    highScore: integer('high_score').notNull().default(0),
    highScoreNotOut: integer('high_score_not_out', { mode: 'boolean' }).notNull().default(false),
    hundreds: integer('hundreds').notNull().default(0),
    fifties: integer('fifties').notNull().default(0),
    fours: integer('fours').notNull().default(0),
    sixes: integer('sixes').notNull().default(0),
    ducks: integer('ducks').notNull().default(0),
    battingAvgX100: integer('batting_avg_x100'),
    strikeRateX100: integer('strike_rate_x100'),
    bowlInnings: integer('bowl_innings').notNull().default(0),
    legalBalls: integer('legal_balls').notNull().default(0),
    runsConceded: integer('runs_conceded').notNull().default(0),
    wickets: integer('wickets').notNull().default(0),
    fourFers: integer('four_fers').notNull().default(0),
    fiveFers: integer('five_fers').notNull().default(0),
    bestBowlingWkts: integer('best_bowling_wkts').notNull().default(0),
    bestBowlingRuns: integer('best_bowling_runs').notNull().default(0),
    bowlingAvgX100: integer('bowling_avg_x100'),
    economyX100: integer('economy_x100'),
    bowlingSrX100: integer('bowling_sr_x100'),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    primaryKey({
      name: 'hist_career_stats_pk',
      columns: [t.playerId, t.format, t.competitionScope, t.gender],
    }),
    index('hist_career_stats_runs_idx').on(t.competitionScope, t.format, t.gender, t.runs),
    index('hist_career_stats_wickets_idx').on(t.competitionScope, t.format, t.gender, t.wickets),
    index('hist_career_stats_hundreds_idx').on(t.competitionScope, t.format, t.gender, t.hundreds),
    check(
      'hist_career_scope_check',
      sql`${t.competitionScope} IN ('INTL', 'IPL', 'DOMESTIC_T20', 'OTHER')`
    ),
    check('hist_career_gender_check', sql`${t.gender} IN ('male', 'female')`),
    check('hist_career_hs_not_out_check', sql`${t.highScoreNotOut} IN (0, 1)`),
    check('hist_career_non_neg_check', sql`${t.matches} >= 0 AND ${t.runs} >= 0 AND ${t.wickets} >= 0 AND ${t.legalBalls} >= 0`),
  ]
);

// ============================================================
// 3. hist_season_stats — Annual aggregates derived strictly from match date
// ============================================================
export const histSeasonStats = sqliteTable(
  'hist_season_stats',
  {
    playerId: text('player_id')
      .notNull()
      .references(() => histPlayers.cricsheetId, { onDelete: 'cascade', onUpdate: 'cascade' }),
    seasonYear: integer('season_year').notNull(),
    format: text('format').notNull(),
    competition: text('competition').notNull(),
    gender: text('gender', { enum: HIST_GENDERS }).notNull(),
    matches: integer('matches').notNull().default(0),
    innings: integer('innings').notNull().default(0),
    notOuts: integer('not_outs').notNull().default(0),
    dismissals: integer('dismissals').notNull().default(0),
    runs: integer('runs').notNull().default(0),
    ballsFaced: integer('balls_faced').notNull().default(0),
    highScore: integer('high_score').notNull().default(0),
    highScoreNotOut: integer('high_score_not_out', { mode: 'boolean' }).notNull().default(false),
    hundreds: integer('hundreds').notNull().default(0),
    fifties: integer('fifties').notNull().default(0),
    fours: integer('fours').notNull().default(0),
    sixes: integer('sixes').notNull().default(0),
    ducks: integer('ducks').notNull().default(0),
    battingAvgX100: integer('batting_avg_x100'),
    strikeRateX100: integer('strike_rate_x100'),
    bowlInnings: integer('bowl_innings').notNull().default(0),
    legalBalls: integer('legal_balls').notNull().default(0),
    runsConceded: integer('runs_conceded').notNull().default(0),
    wickets: integer('wickets').notNull().default(0),
    fourFers: integer('four_fers').notNull().default(0),
    fiveFers: integer('five_fers').notNull().default(0),
    bestBowlingWkts: integer('best_bowling_wkts').notNull().default(0),
    bestBowlingRuns: integer('best_bowling_runs').notNull().default(0),
    bowlingAvgX100: integer('bowling_avg_x100'),
    economyX100: integer('economy_x100'),
    bowlingSrX100: integer('bowling_sr_x100'),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    primaryKey({
      name: 'hist_season_stats_pk',
      columns: [t.playerId, t.seasonYear, t.format, t.competition, t.gender],
    }),
    index('hist_season_stats_runs_idx').on(t.seasonYear, t.competition, t.format, t.gender, t.runs),
    index('hist_season_stats_wickets_idx').on(t.seasonYear, t.competition, t.format, t.gender, t.wickets),
    check('hist_season_year_check', sql`${t.seasonYear} >= 1877 AND ${t.seasonYear} <= 2100`),
    check('hist_season_gender_check', sql`${t.gender} IN ('male', 'female')`),
    check('hist_season_hs_not_out_check', sql`${t.highScoreNotOut} IN (0, 1)`),
    check('hist_season_non_neg_check', sql`${t.matches} >= 0 AND ${t.runs} >= 0 AND ${t.wickets} >= 0 AND ${t.legalBalls} >= 0`),
  ]
);

// ============================================================
// 4. hist_competition_records — Precomputed top-N leaderboards
// ============================================================
export const histCompetitionRecords = sqliteTable(
  'hist_competition_records',
  {
    competition: text('competition').notNull(),
    gender: text('gender', { enum: HIST_GENDERS }).notNull(),
    metric: text('metric', { enum: HIST_RECORD_METRICS }).notNull(),
    rank: integer('rank').notNull(),
    playerId: text('player_id')
      .notNull()
      .references(() => histPlayers.cricsheetId, { onDelete: 'cascade', onUpdate: 'cascade' }),
    value: integer('value').notNull(),
    // Nullable for all-time competition leaderboards; set for season records
    seasonYear: integer('season_year'),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    primaryKey({
      name: 'hist_competition_records_pk',
      columns: [t.competition, t.gender, t.metric, t.rank],
    }),
    index('hist_competition_records_player_idx').on(t.playerId),
    check('hist_records_gender_check', sql`${t.gender} IN ('male', 'female')`),
    check('hist_records_rank_check', sql`${t.rank} >= 1`),
    check(
      'hist_records_metric_check',
      sql`${t.metric} IN ('runs', 'wickets', 'hundreds', 'fifties', 'sixes', 'fours', 'high_score', 'five_fers')`
    ),
  ]
);

// ============================================================
// 5. hist_metadata — Provenance, attribution & archive coverage bounds
// ============================================================
export const histMetadata = sqliteTable('hist_metadata', {
  datasetName: text('dataset_name').primaryKey(),
  license: text('license').notNull(),
  attribution: text('attribution').notNull(),
  coverageFrom: text('coverage_from'),
  coverageTo: text('coverage_to'),
  importedAt: text('imported_at').notNull().default(NOW_ISO_SQL),
  datasetVersion: text('dataset_version').notNull(),
  sourceDetails: text('source_details', { mode: 'json' }).$type<Record<string, unknown> | null>(),
});

export const historySchema = {
  histPlayers,
  histCareerStats,
  histSeasonStats,
  histCompetitionRecords,
  histMetadata,
};
