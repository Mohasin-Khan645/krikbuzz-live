import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

const EXPECTED_TABLES = {
  users: ['id', 'name', 'email', 'password_hash', 'role', 'created_at', 'updated_at'],
  series: [
    'id', 'name', 'short_name', 'category', 'format', 'start_date', 'end_date',
    'status', 'is_popular', 'is_demo', 'provider_name', 'provider_id',
    'last_synced_at', 'created_at', 'updated_at',
  ],
  teams: [
    'id', 'name', 'short_name', 'flag_code', 'country', 'is_international',
    'provider_name', 'provider_id', 'created_at', 'updated_at',
  ],
  players: [
    'id', 'name', 'role', 'batting_style', 'bowling_style', 'team_id',
    'provider_name', 'provider_id', 'created_at', 'updated_at',
  ],
  standings: [
    'id', 'series_id', 'team_id', 'group_name', 'played', 'won', 'lost',
    'tied', 'no_result', 'points', 'net_run_rate', 'position', 'updated_at',
  ],
  provider_sync_logs: [
    'id', 'provider_name', 'sync_type', 'status', 'records_processed',
    'duration_ms', 'error_message', 'created_at',
  ],
  matches: [
    'id', 'title', 'series_id', 'series_name', 'category', 'match_number',
    'venue', 'format', 'overs_limit', 'is_demo', 'status', 'scheduled_at',
    'started_at', 'completed_at', 'team_a_name', 'team_a_short', 'team_a_flag',
    'team_b_name', 'team_b_short', 'team_b_flag', 'toss_winner', 'toss_decision',
    'result_text', 'current_seq', 'current_innings', 'target_runs', 'cycle_count',
    'provider_name', 'provider_id', 'last_synced_at', 'metadata', 'created_at', 'updated_at',
  ],
  innings: [
    'id', 'match_id', 'innings_number', 'batting_team', 'bowling_team',
    'total_runs', 'wickets', 'legal_balls', 'extras', 'status', 'started_at', 'ended_at',
  ],
  balls: [
    'id', 'match_id', 'innings_id', 'innings_number', 'seq', 'over_number',
    'ball_in_over', 'is_legal', 'batter_name', 'non_striker_name', 'bowler_name',
    'runs_off_bat', 'extra_runs', 'extra_type', 'total_runs', 'is_boundary',
    'is_wicket', 'wicket_type', 'dismissed_batter', 'score_after', 'wickets_after',
    'legal_balls_after', 'short_commentary', 'created_at',
  ],
  predictions: ['id', 'user_id', 'match_id', 'innings_number', 'over_number', 'bucket', 'created_at'],
  prediction_results: ['id', 'prediction_id', 'actual_runs', 'actual_bucket', 'points_awarded', 'scored_at'],
  chat_messages: [
    'id', 'match_id', 'user_id', 'user_name', 'content', 'moderation_status',
    'moderation_reason', 'created_at',
  ],
  ai_commentaries: ['id', 'ball_id', 'text', 'provider', 'status', 'error', 'created_at', 'updated_at'],
  match_events: ['id', 'match_id', 'type', 'severity', 'message', 'payload', 'created_at'],
  ai_conversations: ['id', 'user_id', 'match_id', 'title', 'created_at', 'updated_at'],
  ai_messages: [
    'id', 'conversation_id', 'role', 'content', 'citations', 'tools_used',
    'provider', 'grounding_status', 'as_of_seq', 'created_at',
  ],
  revoked_tokens: ['jti', 'expires_at', 'revoked_at'],
};

const EXPECTED_INDEXES = [
  'users_email_key', 'users_role_idx',
  'series_category_status_idx', 'series_is_popular_status_idx', 'series_provider_name_provider_id_key',
  'teams_short_name_key', 'teams_is_international_idx', 'teams_provider_name_provider_id_key',
  'players_team_id_idx', 'players_provider_name_provider_id_key',
  'standings_series_id_position_idx', 'standings_series_id_team_id_group_name_key',
  'provider_sync_logs_provider_name_created_at_idx', 'provider_sync_logs_sync_type_created_at_idx',
  'matches_status_scheduled_at_idx', 'matches_category_status_idx', 'matches_series_id_status_idx', 'matches_provider_name_provider_id_key',
  'innings_match_id_idx', 'innings_match_id_innings_number_key',
  'balls_match_id_innings_number_over_number_idx', 'balls_match_id_created_at_idx', 'balls_match_id_seq_key',
  'predictions_match_id_innings_number_over_number_idx', 'predictions_user_id_match_id_idx', 'predictions_user_id_match_id_innings_number_over_number_key',
  'prediction_results_prediction_id_key',
  'chat_messages_match_id_moderation_status_created_at_idx',
  'ai_commentaries_ball_id_key',
  'match_events_match_id_created_at_idx', 'match_events_severity_created_at_idx',
  'ai_conversations_user_id_updated_at_idx', 'ai_messages_conversation_id_created_at_idx',
  'revoked_tokens_expires_at_idx',
];

function readMigration(name) {
  return fs.readFileSync(path.join(migrationsDir, name), 'utf8');
}

function buildMigratedDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readMigration('0001_init.sql'));
  db.exec(readMigration('0002_add_ai_conversations.sql'));

  // Seed representative rows BEFORE 0003 table rebuild to prove data + FK preservation
  db.exec(`
    INSERT INTO users (id, name, email, password_hash, role) VALUES ('u1', 'Admin', 'a@test.com', '$pbkdf2-sha256$i=100000$x$y', 'admin');
    INSERT INTO series (id, name, short_name) VALUES ('s1', 'Series 1', 'S1');
    INSERT INTO teams (id, name, short_name) VALUES ('t1', 'India', 'IND'), ('t2', 'Australia', 'AUS');
    INSERT INTO matches (id, title, series_id, series_name, venue, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, status)
      VALUES ('m1', 'IND vs AUS', 's1', 'Series 1', 'Mumbai', 'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'IND', 'bat', 'live');
    INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team) VALUES ('i1', 'm1', 1, 'IND', 'AUS');
    INSERT INTO balls (id, match_id, innings_id, innings_number, seq, over_number, ball_in_over, batter_name, non_striker_name, bowler_name, score_after, wickets_after, legal_balls_after, short_commentary)
      VALUES ('b1', 'm1', 'i1', 1, 1, 1, 1, 'A', 'B', 'C', 4, 0, 1, 'FOUR');
  `);

  db.exec(readMigration('0003_add_non_live_match_statuses.sql'));
  db.exec(readMigration('0004_add_revoked_tokens.sql'));
  return db;
}

test('D1 migrations create all 17 tables with exact Prisma columns and indexes', () => {
  const db = buildMigratedDb();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);

  assert.deepEqual(tables, Object.keys(EXPECTED_TABLES).sort());

  for (const [table, expectedCols] of Object.entries(EXPECTED_TABLES)) {
    const actualCols = db.prepare(`PRAGMA table_info("${table}")`).all().map((r) => r.name);
    assert.deepEqual(actualCols, expectedCols, `Column mismatch on table ${table}`);
  }

  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
    .all()
    .map((r) => r.name);

  for (const idx of EXPECTED_INDEXES) {
    assert.ok(indexes.includes(idx), `Missing index ${idx}`);
  }

  // Zero FK violations after 0003 table rebuild and data preserved
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM matches').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM balls').get().c, 1);

  // Confirm ISO-8601 UTC millisecond default format
  const created = db.prepare("SELECT created_at FROM users WHERE id = 'u1'").get().created_at;
  assert.match(created, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  db.close();
});

test('D1 CHECK, UNIQUE, NULLS-DISTINCT, and FK CASCADE / SET NULL constraints behave identically to PostgreSQL', () => {
  const db = buildMigratedDb();

  // Extended MatchStatus values accepted after 0003
  for (const st of ['upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed']) {
    db.prepare(`UPDATE matches SET status = ? WHERE id = 'm1'`).run(st);
  }
  assert.throws(() => db.prepare(`UPDATE matches SET status = 'invalid' WHERE id = 'm1'`).run());

  // Other enum CHECK constraints reject invalid values
  assert.throws(() =>
    db.exec(`INSERT INTO users (id, name, email, password_hash, role) VALUES ('u2', 'X', 'x@test.com', 'h', 'superuser')`)
  );
  assert.throws(() =>
    db.exec(`INSERT INTO predictions (id, user_id, match_id, innings_number, over_number, bucket) VALUES ('p1', 'u1', 'm1', 1, 1, '1-4')`)
  );

  // Unique constraint blocks duplicate (match_id, seq)
  assert.throws(() =>
    db.exec(`INSERT INTO balls (id, match_id, innings_id, innings_number, seq, over_number, ball_in_over, batter_name, non_striker_name, bowler_name, score_after, wickets_after, legal_balls_after, short_commentary) VALUES ('b2', 'm1', 'i1', 1, 1, 1, 2, 'A', 'B', 'C', 5, 0, 2, '1')`)
  );

  // NULLS DISTINCT preserved: multiple (NULL, NULL) provider pairs allowed
  db.exec(`INSERT INTO matches (id, title, series_name, venue, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, provider_name, provider_id) VALUES ('m2', 'Local 2', 'S', 'V', 'A', 'A', '', 'B', 'B', '', 'A', 'bat', NULL, NULL)`);
  db.exec(`INSERT INTO matches (id, title, series_name, venue, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, provider_name, provider_id) VALUES ('m3', 'Local 3', 'S', 'V', 'A', 'A', '', 'B', 'B', '', 'A', 'bat', NULL, NULL)`);

  // ON DELETE SET NULL: deleting series s1 sets matches.series_id = NULL without deleting m1
  db.exec(`DELETE FROM series WHERE id = 's1'`);
  assert.equal(db.prepare("SELECT series_id FROM matches WHERE id = 'm1'").get().series_id, null);

  // ON DELETE CASCADE: deleting match m1 cascades to innings & balls
  db.exec(`DELETE FROM matches WHERE id = 'm1'`);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM innings').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM balls').get().c, 0);

  // Revoked token table enforces unique jti
  db.exec(`INSERT INTO revoked_tokens (jti, expires_at) VALUES ('j1', '2026-12-29T00:00:00.000Z')`);
  assert.throws(() => db.exec(`INSERT INTO revoked_tokens (jti, expires_at) VALUES ('j1', '2026-12-29T00:00:00.000Z')`));

  // Idempotency of 0001, 0002, and 0004 re-runs
  db.exec(readMigration('0001_init.sql'));
  db.exec(readMigration('0002_add_ai_conversations.sql'));
  db.exec(readMigration('0004_add_revoked_tokens.sql'));

  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
  db.close();
});

test('Drizzle schema exports all 17 tables matching D1 table names', () => {
  const schemaSrc = fs.readFileSync(path.resolve(__dirname, '../src/db/schema.ts'), 'utf8');
  for (const tableName of Object.keys(EXPECTED_TABLES)) {
    assert.ok(
      schemaSrc.includes(`'${tableName}'`),
      `Drizzle schema missing table '${tableName}'`
    );
  }
});
