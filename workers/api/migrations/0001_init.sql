-- Krikbuzz Live D1 Migration 0001: Initial schema (14 tables)
-- Mirrors backend/prisma/migrations/20261226000000_init/migration.sql for SQLite / Cloudflare D1.
-- Enum types mapped to TEXT with CHECK constraints; booleans to INTEGER (0/1); timestamps to ISO-8601 UTC TEXT.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS "users" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'fan' CHECK ("role" IN ('fan', 'admin')),
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS "series" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "short_name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'international',
    "format" TEXT NOT NULL DEFAULT 'T20',
    "start_date" TEXT,
    "end_date" TEXT,
    "status" TEXT NOT NULL DEFAULT 'live',
    "is_popular" INTEGER NOT NULL DEFAULT 0 CHECK ("is_popular" IN (0, 1)),
    "is_demo" INTEGER NOT NULL DEFAULT 0 CHECK ("is_demo" IN (0, 1)),
    "provider_name" TEXT,
    "provider_id" TEXT,
    "last_synced_at" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS "teams" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "short_name" TEXT NOT NULL,
    "flag_code" TEXT NOT NULL DEFAULT '',
    "country" TEXT,
    "is_international" INTEGER NOT NULL DEFAULT 1 CHECK ("is_international" IN (0, 1)),
    "provider_name" TEXT,
    "provider_id" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS "players" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "role" TEXT,
    "batting_style" TEXT,
    "bowling_style" TEXT,
    "team_id" TEXT,
    "provider_name" TEXT,
    "provider_id" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "standings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "series_id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "group_name" TEXT NOT NULL DEFAULT 'Main',
    "played" INTEGER NOT NULL DEFAULT 0,
    "won" INTEGER NOT NULL DEFAULT 0,
    "lost" INTEGER NOT NULL DEFAULT 0,
    "tied" INTEGER NOT NULL DEFAULT 0,
    "no_result" INTEGER NOT NULL DEFAULT 0,
    "points" INTEGER NOT NULL DEFAULT 0,
    "net_run_rate" REAL NOT NULL DEFAULT 0,
    "position" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("series_id") REFERENCES "series"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "provider_sync_logs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "provider_name" TEXT NOT NULL,
    "sync_type" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "records_processed" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "error_message" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS "matches" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "series_id" TEXT,
    "series_name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'demo',
    "match_number" TEXT,
    "venue" TEXT NOT NULL,
    "format" TEXT NOT NULL DEFAULT 'T20',
    "overs_limit" INTEGER NOT NULL DEFAULT 20,
    "is_demo" INTEGER NOT NULL DEFAULT 0 CHECK ("is_demo" IN (0, 1)),
    "status" TEXT NOT NULL DEFAULT 'live' CHECK ("status" IN ('upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed')),
    "scheduled_at" TEXT,
    "started_at" TEXT,
    "completed_at" TEXT,
    "team_a_name" TEXT NOT NULL,
    "team_a_short" TEXT NOT NULL,
    "team_a_flag" TEXT NOT NULL,
    "team_b_name" TEXT NOT NULL,
    "team_b_short" TEXT NOT NULL,
    "team_b_flag" TEXT NOT NULL,
    "toss_winner" TEXT NOT NULL,
    "toss_decision" TEXT NOT NULL,
    "result_text" TEXT,
    "current_seq" INTEGER NOT NULL DEFAULT 0,
    "current_innings" INTEGER NOT NULL DEFAULT 1,
    "target_runs" INTEGER,
    "cycle_count" INTEGER NOT NULL DEFAULT 1,
    "provider_name" TEXT,
    "provider_id" TEXT,
    "last_synced_at" TEXT,
    "metadata" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("series_id") REFERENCES "series"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "innings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "match_id" TEXT NOT NULL,
    "innings_number" INTEGER NOT NULL,
    "batting_team" TEXT NOT NULL,
    "bowling_team" TEXT NOT NULL,
    "total_runs" INTEGER NOT NULL DEFAULT 0,
    "wickets" INTEGER NOT NULL DEFAULT 0,
    "legal_balls" INTEGER NOT NULL DEFAULT 0,
    "extras" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'completed')),
    "started_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "ended_at" TEXT,
    FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "balls" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "match_id" TEXT NOT NULL,
    "innings_id" TEXT NOT NULL,
    "innings_number" INTEGER NOT NULL,
    "seq" INTEGER NOT NULL,
    "over_number" INTEGER NOT NULL,
    "ball_in_over" INTEGER NOT NULL,
    "is_legal" INTEGER NOT NULL DEFAULT 1 CHECK ("is_legal" IN (0, 1)),
    "batter_name" TEXT NOT NULL,
    "non_striker_name" TEXT NOT NULL,
    "bowler_name" TEXT NOT NULL,
    "runs_off_bat" INTEGER NOT NULL DEFAULT 0,
    "extra_runs" INTEGER NOT NULL DEFAULT 0,
    "extra_type" TEXT NOT NULL DEFAULT 'none' CHECK ("extra_type" IN ('none', 'wide', 'noball', 'bye', 'legbye')),
    "total_runs" INTEGER NOT NULL DEFAULT 0,
    "is_boundary" INTEGER NOT NULL DEFAULT 0 CHECK ("is_boundary" IN (0, 1)),
    "is_wicket" INTEGER NOT NULL DEFAULT 0 CHECK ("is_wicket" IN (0, 1)),
    "wicket_type" TEXT,
    "dismissed_batter" TEXT,
    "score_after" INTEGER NOT NULL,
    "wickets_after" INTEGER NOT NULL,
    "legal_balls_after" INTEGER NOT NULL,
    "short_commentary" TEXT NOT NULL,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("innings_id") REFERENCES "innings"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "predictions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "match_id" TEXT NOT NULL,
    "innings_number" INTEGER NOT NULL,
    "over_number" INTEGER NOT NULL,
    "bucket" TEXT NOT NULL CHECK ("bucket" IN ('0-5', '6-10', '11+')),
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "prediction_results" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "prediction_id" TEXT NOT NULL,
    "actual_runs" INTEGER NOT NULL,
    "actual_bucket" TEXT NOT NULL CHECK ("actual_bucket" IN ('0-5', '6-10', '11+')),
    "points_awarded" INTEGER NOT NULL,
    "scored_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("prediction_id") REFERENCES "predictions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "chat_messages" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "match_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "moderation_status" TEXT NOT NULL DEFAULT 'allowed' CHECK ("moderation_status" IN ('allowed', 'blocked')),
    "moderation_reason" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "ai_commentaries" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "ball_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'gemini',
    "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'generated', 'fallback', 'unavailable')),
    "error" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("ball_id") REFERENCES "balls"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "match_events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "match_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'info',
    "message" TEXT NOT NULL,
    "payload" TEXT,
    "created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    FOREIGN KEY ("match_id") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- Unique indexes
CREATE UNIQUE INDEX IF NOT EXISTS "users_email_key" ON "users"("email");
CREATE UNIQUE INDEX IF NOT EXISTS "series_provider_name_provider_id_key" ON "series"("provider_name", "provider_id");
CREATE UNIQUE INDEX IF NOT EXISTS "teams_short_name_key" ON "teams"("short_name");
CREATE UNIQUE INDEX IF NOT EXISTS "teams_provider_name_provider_id_key" ON "teams"("provider_name", "provider_id");
CREATE UNIQUE INDEX IF NOT EXISTS "players_provider_name_provider_id_key" ON "players"("provider_name", "provider_id");
CREATE UNIQUE INDEX IF NOT EXISTS "standings_series_id_team_id_group_name_key" ON "standings"("series_id", "team_id", "group_name");
CREATE UNIQUE INDEX IF NOT EXISTS "matches_provider_name_provider_id_key" ON "matches"("provider_name", "provider_id");
CREATE UNIQUE INDEX IF NOT EXISTS "innings_match_id_innings_number_key" ON "innings"("match_id", "innings_number");
CREATE UNIQUE INDEX IF NOT EXISTS "balls_match_id_seq_key" ON "balls"("match_id", "seq");
CREATE UNIQUE INDEX IF NOT EXISTS "predictions_user_id_match_id_innings_number_over_number_key" ON "predictions"("user_id", "match_id", "innings_number", "over_number");
CREATE UNIQUE INDEX IF NOT EXISTS "prediction_results_prediction_id_key" ON "prediction_results"("prediction_id");
CREATE UNIQUE INDEX IF NOT EXISTS "ai_commentaries_ball_id_key" ON "ai_commentaries"("ball_id");

-- Secondary indexes
CREATE INDEX IF NOT EXISTS "users_role_idx" ON "users"("role");
CREATE INDEX IF NOT EXISTS "series_category_status_idx" ON "series"("category", "status");
CREATE INDEX IF NOT EXISTS "series_is_popular_status_idx" ON "series"("is_popular", "status");
CREATE INDEX IF NOT EXISTS "teams_is_international_idx" ON "teams"("is_international");
CREATE INDEX IF NOT EXISTS "players_team_id_idx" ON "players"("team_id");
CREATE INDEX IF NOT EXISTS "standings_series_id_position_idx" ON "standings"("series_id", "position");
CREATE INDEX IF NOT EXISTS "provider_sync_logs_provider_name_created_at_idx" ON "provider_sync_logs"("provider_name", "created_at");
CREATE INDEX IF NOT EXISTS "provider_sync_logs_sync_type_created_at_idx" ON "provider_sync_logs"("sync_type", "created_at");
CREATE INDEX IF NOT EXISTS "matches_status_scheduled_at_idx" ON "matches"("status", "scheduled_at");
CREATE INDEX IF NOT EXISTS "matches_category_status_idx" ON "matches"("category", "status");
CREATE INDEX IF NOT EXISTS "matches_series_id_status_idx" ON "matches"("series_id", "status");
CREATE INDEX IF NOT EXISTS "innings_match_id_idx" ON "innings"("match_id");
CREATE INDEX IF NOT EXISTS "balls_match_id_innings_number_over_number_idx" ON "balls"("match_id", "innings_number", "over_number");
CREATE INDEX IF NOT EXISTS "balls_match_id_created_at_idx" ON "balls"("match_id", "created_at");
CREATE INDEX IF NOT EXISTS "predictions_match_id_innings_number_over_number_idx" ON "predictions"("match_id", "innings_number", "over_number");
CREATE INDEX IF NOT EXISTS "predictions_user_id_match_id_idx" ON "predictions"("user_id", "match_id");
CREATE INDEX IF NOT EXISTS "chat_messages_match_id_moderation_status_created_at_idx" ON "chat_messages"("match_id", "moderation_status", "created_at");
CREATE INDEX IF NOT EXISTS "match_events_match_id_created_at_idx" ON "match_events"("match_id", "created_at");
CREATE INDEX IF NOT EXISTS "match_events_severity_created_at_idx" ON "match_events"("severity", "created_at");
