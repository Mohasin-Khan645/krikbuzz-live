-- Krikbuzz Live — Separate Historical Cricket Database (krikbuzz-history-db)
-- Migration 0001_history_init.sql
--
-- IMPORTANT:
-- - This migration targets ONLY the separate historical D1 database.
-- - Do NOT apply to the live 17-table `krikbuzz-db-production` database.
-- - Rate/average columns use integer fixed-point scaling (`*_x100`, e.g., 5234 = 52.34)
--   to prevent floating-point aggregation drift. NULL = undefined denominator.

PRAGMA foreign_keys = ON;

-- 1. hist_players
CREATE TABLE IF NOT EXISTS "hist_players" (
  "cricsheet_id" TEXT PRIMARY KEY NOT NULL,
  "name" TEXT NOT NULL,
  "normalized_name" TEXT NOT NULL,
  "country" TEXT,
  "formats" TEXT NOT NULL DEFAULT '',
  "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS "hist_players_normalized_name_idx" ON "hist_players" ("normalized_name");
CREATE INDEX IF NOT EXISTS "hist_players_country_idx" ON "hist_players" ("country");

-- 2. hist_career_stats
CREATE TABLE IF NOT EXISTS "hist_career_stats" (
  "player_id" TEXT NOT NULL,
  "format" TEXT NOT NULL,
  "competition_scope" TEXT NOT NULL CHECK ("competition_scope" IN ('INTL', 'IPL', 'DOMESTIC_T20', 'OTHER')),
  "gender" TEXT NOT NULL CHECK ("gender" IN ('male', 'female')),
  "matches" INTEGER NOT NULL DEFAULT 0,
  "innings" INTEGER NOT NULL DEFAULT 0,
  "not_outs" INTEGER NOT NULL DEFAULT 0,
  "dismissals" INTEGER NOT NULL DEFAULT 0,
  "runs" INTEGER NOT NULL DEFAULT 0,
  "balls_faced" INTEGER NOT NULL DEFAULT 0,
  "high_score" INTEGER NOT NULL DEFAULT 0,
  "high_score_not_out" INTEGER NOT NULL DEFAULT 0 CHECK ("high_score_not_out" IN (0, 1)),
  "hundreds" INTEGER NOT NULL DEFAULT 0,
  "fifties" INTEGER NOT NULL DEFAULT 0,
  "fours" INTEGER NOT NULL DEFAULT 0,
  "sixes" INTEGER NOT NULL DEFAULT 0,
  "ducks" INTEGER NOT NULL DEFAULT 0,
  "batting_avg_x100" INTEGER,
  "strike_rate_x100" INTEGER,
  "bowl_innings" INTEGER NOT NULL DEFAULT 0,
  "legal_balls" INTEGER NOT NULL DEFAULT 0,
  "runs_conceded" INTEGER NOT NULL DEFAULT 0,
  "wickets" INTEGER NOT NULL DEFAULT 0,
  "four_fers" INTEGER NOT NULL DEFAULT 0,
  "five_fers" INTEGER NOT NULL DEFAULT 0,
  "best_bowling_wkts" INTEGER NOT NULL DEFAULT 0,
  "best_bowling_runs" INTEGER NOT NULL DEFAULT 0,
  "bowling_avg_x100" INTEGER,
  "economy_x100" INTEGER,
  "bowling_sr_x100" INTEGER,
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY ("player_id", "format", "competition_scope", "gender"),
  CHECK ("matches" >= 0 AND "runs" >= 0 AND "wickets" >= 0 AND "legal_balls" >= 0),
  FOREIGN KEY ("player_id") REFERENCES "hist_players"("cricsheet_id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "hist_career_stats_runs_idx" ON "hist_career_stats" ("competition_scope", "format", "gender", "runs");
CREATE INDEX IF NOT EXISTS "hist_career_stats_wickets_idx" ON "hist_career_stats" ("competition_scope", "format", "gender", "wickets");
CREATE INDEX IF NOT EXISTS "hist_career_stats_hundreds_idx" ON "hist_career_stats" ("competition_scope", "format", "gender", "hundreds");

-- 3. hist_season_stats
CREATE TABLE IF NOT EXISTS "hist_season_stats" (
  "player_id" TEXT NOT NULL,
  "season_year" INTEGER NOT NULL CHECK ("season_year" >= 1877 AND "season_year" <= 2100),
  "format" TEXT NOT NULL,
  "competition" TEXT NOT NULL,
  "gender" TEXT NOT NULL CHECK ("gender" IN ('male', 'female')),
  "matches" INTEGER NOT NULL DEFAULT 0,
  "innings" INTEGER NOT NULL DEFAULT 0,
  "not_outs" INTEGER NOT NULL DEFAULT 0,
  "dismissals" INTEGER NOT NULL DEFAULT 0,
  "runs" INTEGER NOT NULL DEFAULT 0,
  "balls_faced" INTEGER NOT NULL DEFAULT 0,
  "high_score" INTEGER NOT NULL DEFAULT 0,
  "high_score_not_out" INTEGER NOT NULL DEFAULT 0 CHECK ("high_score_not_out" IN (0, 1)),
  "hundreds" INTEGER NOT NULL DEFAULT 0,
  "fifties" INTEGER NOT NULL DEFAULT 0,
  "fours" INTEGER NOT NULL DEFAULT 0,
  "sixes" INTEGER NOT NULL DEFAULT 0,
  "ducks" INTEGER NOT NULL DEFAULT 0,
  "batting_avg_x100" INTEGER,
  "strike_rate_x100" INTEGER,
  "bowl_innings" INTEGER NOT NULL DEFAULT 0,
  "legal_balls" INTEGER NOT NULL DEFAULT 0,
  "runs_conceded" INTEGER NOT NULL DEFAULT 0,
  "wickets" INTEGER NOT NULL DEFAULT 0,
  "four_fers" INTEGER NOT NULL DEFAULT 0,
  "five_fers" INTEGER NOT NULL DEFAULT 0,
  "best_bowling_wkts" INTEGER NOT NULL DEFAULT 0,
  "best_bowling_runs" INTEGER NOT NULL DEFAULT 0,
  "bowling_avg_x100" INTEGER,
  "economy_x100" INTEGER,
  "bowling_sr_x100" INTEGER,
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY ("player_id", "season_year", "format", "competition", "gender"),
  CHECK ("matches" >= 0 AND "runs" >= 0 AND "wickets" >= 0 AND "legal_balls" >= 0),
  FOREIGN KEY ("player_id") REFERENCES "hist_players"("cricsheet_id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "hist_season_stats_runs_idx" ON "hist_season_stats" ("season_year", "competition", "format", "gender", "runs");
CREATE INDEX IF NOT EXISTS "hist_season_stats_wickets_idx" ON "hist_season_stats" ("season_year", "competition", "format", "gender", "wickets");

-- 4. hist_competition_records
CREATE TABLE IF NOT EXISTS "hist_competition_records" (
  "competition" TEXT NOT NULL,
  "gender" TEXT NOT NULL CHECK ("gender" IN ('male', 'female')),
  "metric" TEXT NOT NULL CHECK ("metric" IN ('runs', 'wickets', 'hundreds', 'fifties', 'sixes', 'fours', 'high_score', 'five_fers')),
  "rank" INTEGER NOT NULL CHECK ("rank" >= 1),
  "player_id" TEXT NOT NULL,
  "value" INTEGER NOT NULL,
  "season_year" INTEGER,
  "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY ("competition", "gender", "metric", "rank"),
  FOREIGN KEY ("player_id") REFERENCES "hist_players"("cricsheet_id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "hist_competition_records_player_idx" ON "hist_competition_records" ("player_id");

-- 5. hist_metadata
CREATE TABLE IF NOT EXISTS "hist_metadata" (
  "dataset_name" TEXT PRIMARY KEY NOT NULL,
  "license" TEXT NOT NULL,
  "attribution" TEXT NOT NULL,
  "coverage_from" TEXT,
  "coverage_to" TEXT,
  "imported_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "dataset_version" TEXT NOT NULL,
  "source_details" TEXT
);
