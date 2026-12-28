import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

// ============================================================
// Enum literal tuples (mirrored exactly from Prisma schema)
// ============================================================
export const ROLES = ['fan', 'admin'] as const;
export const MATCH_STATUSES = [
  'upcoming',
  'live',
  'completed',
  'abandoned',
  'cancelled',
  'postponed',
] as const;
export const INNINGS_STATUSES = ['active', 'completed'] as const;
export const EXTRA_TYPES = ['none', 'wide', 'noball', 'bye', 'legbye'] as const;
export const PREDICTION_BUCKETS = ['0-5', '6-10', '11+'] as const;
export const MODERATION_STATUSES = ['allowed', 'blocked'] as const;
export const COMMENTARY_STATUSES = [
  'pending',
  'generated',
  'fallback',
  'unavailable',
] as const;

export type Role = (typeof ROLES)[number];
export type MatchStatus = (typeof MATCH_STATUSES)[number];
export type InningsStatus = (typeof INNINGS_STATUSES)[number];
export type ExtraType = (typeof EXTRA_TYPES)[number];
export type PredictionBucket = (typeof PREDICTION_BUCKETS)[number];
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];
export type CommentaryStatus = (typeof COMMENTARY_STATUSES)[number];

// SQLite ISO-8601 UTC millisecond default matching PostgreSQL TIMESTAMPTZ(3) JSON output
const NOW_ISO_SQL = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

// ============================================================
// 1. users
// ============================================================
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role', { enum: ROLES }).notNull().default('fan'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('users_email_key').on(t.email),
    index('users_role_idx').on(t.role),
    check('users_role_check', sql`${t.role} IN ('fan', 'admin')`),
  ]
);

// ============================================================
// 2. series
// ============================================================
export const series = sqliteTable(
  'series',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    shortName: text('short_name').notNull(),
    category: text('category').notNull().default('international'),
    format: text('format').notNull().default('T20'),
    startDate: text('start_date'),
    endDate: text('end_date'),
    status: text('status').notNull().default('live'),
    isPopular: integer('is_popular', { mode: 'boolean' }).notNull().default(false),
    isDemo: integer('is_demo', { mode: 'boolean' }).notNull().default(false),
    providerName: text('provider_name'),
    providerId: text('provider_id'),
    lastSyncedAt: text('last_synced_at'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('series_provider_name_provider_id_key').on(t.providerName, t.providerId),
    index('series_category_status_idx').on(t.category, t.status),
    index('series_is_popular_status_idx').on(t.isPopular, t.status),
    check('series_is_popular_check', sql`${t.isPopular} IN (0, 1)`),
    check('series_is_demo_check', sql`${t.isDemo} IN (0, 1)`),
  ]
);

// ============================================================
// 3. teams
// ============================================================
export const teams = sqliteTable(
  'teams',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    shortName: text('short_name').notNull(),
    flagCode: text('flag_code').notNull().default(''),
    country: text('country'),
    isInternational: integer('is_international', { mode: 'boolean' }).notNull().default(true),
    providerName: text('provider_name'),
    providerId: text('provider_id'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('teams_short_name_key').on(t.shortName),
    uniqueIndex('teams_provider_name_provider_id_key').on(t.providerName, t.providerId),
    index('teams_is_international_idx').on(t.isInternational),
    check('teams_is_international_check', sql`${t.isInternational} IN (0, 1)`),
  ]
);

// ============================================================
// 4. players
// ============================================================
export const players = sqliteTable(
  'players',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    role: text('role'),
    battingStyle: text('batting_style'),
    bowlingStyle: text('bowling_style'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null', onUpdate: 'cascade' }),
    providerName: text('provider_name'),
    providerId: text('provider_id'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('players_provider_name_provider_id_key').on(t.providerName, t.providerId),
    index('players_team_id_idx').on(t.teamId),
  ]
);

// ============================================================
// 5. standings
// ============================================================
export const standings = sqliteTable(
  'standings',
  {
    id: text('id').primaryKey(),
    seriesId: text('series_id')
      .notNull()
      .references(() => series.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    groupName: text('group_name').notNull().default('Main'),
    played: integer('played').notNull().default(0),
    won: integer('won').notNull().default(0),
    lost: integer('lost').notNull().default(0),
    tied: integer('tied').notNull().default(0),
    noResult: integer('no_result').notNull().default(0),
    points: integer('points').notNull().default(0),
    netRunRate: real('net_run_rate').notNull().default(0),
    position: integer('position').notNull().default(1),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('standings_series_id_team_id_group_name_key').on(t.seriesId, t.teamId, t.groupName),
    index('standings_series_id_position_idx').on(t.seriesId, t.position),
  ]
);

// ============================================================
// 6. provider_sync_logs
// ============================================================
export const providerSyncLogs = sqliteTable(
  'provider_sync_logs',
  {
    id: text('id').primaryKey(),
    providerName: text('provider_name').notNull(),
    syncType: text('sync_type').notNull(),
    status: text('status').notNull(),
    recordsProcessed: integer('records_processed').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    errorMessage: text('error_message'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    index('provider_sync_logs_provider_name_created_at_idx').on(t.providerName, t.createdAt),
    index('provider_sync_logs_sync_type_created_at_idx').on(t.syncType, t.createdAt),
  ]
);

// ============================================================
// 7. matches
// ============================================================
export const matches = sqliteTable(
  'matches',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    seriesId: text('series_id').references(() => series.id, { onDelete: 'set null', onUpdate: 'cascade' }),
    seriesName: text('series_name').notNull(),
    category: text('category').notNull().default('demo'),
    matchNumber: text('match_number'),
    venue: text('venue').notNull(),
    format: text('format').notNull().default('T20'),
    oversLimit: integer('overs_limit').notNull().default(20),
    isDemo: integer('is_demo', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: MATCH_STATUSES }).notNull().default('live'),
    scheduledAt: text('scheduled_at'),
    startedAt: text('started_at'),
    completedAt: text('completed_at'),
    teamAName: text('team_a_name').notNull(),
    teamAShort: text('team_a_short').notNull(),
    teamAFlag: text('team_a_flag').notNull(),
    teamBName: text('team_b_name').notNull(),
    teamBShort: text('team_b_short').notNull(),
    teamBFlag: text('team_b_flag').notNull(),
    tossWinner: text('toss_winner').notNull(),
    tossDecision: text('toss_decision').notNull(),
    resultText: text('result_text'),
    currentSeq: integer('current_seq').notNull().default(0),
    currentInnings: integer('current_innings').notNull().default(1),
    targetRuns: integer('target_runs'),
    cycleCount: integer('cycle_count').notNull().default(1),
    providerName: text('provider_name'),
    providerId: text('provider_id'),
    lastSyncedAt: text('last_synced_at'),
    metadata: text('metadata', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('matches_provider_name_provider_id_key').on(t.providerName, t.providerId),
    index('matches_status_scheduled_at_idx').on(t.status, t.scheduledAt),
    index('matches_category_status_idx').on(t.category, t.status),
    index('matches_series_id_status_idx').on(t.seriesId, t.status),
    check('matches_is_demo_check', sql`${t.isDemo} IN (0, 1)`),
    check(
      'matches_status_check',
      sql`${t.status} IN ('upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed')`
    ),
  ]
);

// ============================================================
// 8. innings
// ============================================================
export const innings = sqliteTable(
  'innings',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    inningsNumber: integer('innings_number').notNull(),
    battingTeam: text('batting_team').notNull(),
    bowlingTeam: text('bowling_team').notNull(),
    totalRuns: integer('total_runs').notNull().default(0),
    wickets: integer('wickets').notNull().default(0),
    legalBalls: integer('legal_balls').notNull().default(0),
    extras: integer('extras').notNull().default(0),
    status: text('status', { enum: INNINGS_STATUSES }).notNull().default('active'),
    startedAt: text('started_at').notNull().default(NOW_ISO_SQL),
    endedAt: text('ended_at'),
  },
  (t) => [
    uniqueIndex('innings_match_id_innings_number_key').on(t.matchId, t.inningsNumber),
    index('innings_match_id_idx').on(t.matchId),
    check('innings_status_check', sql`${t.status} IN ('active', 'completed')`),
  ]
);

// ============================================================
// 9. balls
// ============================================================
export const balls = sqliteTable(
  'balls',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    inningsId: text('innings_id')
      .notNull()
      .references(() => innings.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    inningsNumber: integer('innings_number').notNull(),
    seq: integer('seq').notNull(),
    overNumber: integer('over_number').notNull(),
    ballInOver: integer('ball_in_over').notNull(),
    isLegal: integer('is_legal', { mode: 'boolean' }).notNull().default(true),
    batterName: text('batter_name').notNull(),
    nonStrikerName: text('non_striker_name').notNull(),
    bowlerName: text('bowler_name').notNull(),
    runsOffBat: integer('runs_off_bat').notNull().default(0),
    extraRuns: integer('extra_runs').notNull().default(0),
    extraType: text('extra_type', { enum: EXTRA_TYPES }).notNull().default('none'),
    totalRuns: integer('total_runs').notNull().default(0),
    isBoundary: integer('is_boundary', { mode: 'boolean' }).notNull().default(false),
    isWicket: integer('is_wicket', { mode: 'boolean' }).notNull().default(false),
    wicketType: text('wicket_type'),
    dismissedBatter: text('dismissed_batter'),
    scoreAfter: integer('score_after').notNull(),
    wicketsAfter: integer('wickets_after').notNull(),
    legalBallsAfter: integer('legal_balls_after').notNull(),
    shortCommentary: text('short_commentary').notNull(),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('balls_match_id_seq_key').on(t.matchId, t.seq),
    index('balls_match_id_innings_number_over_number_idx').on(t.matchId, t.inningsNumber, t.overNumber),
    index('balls_match_id_created_at_idx').on(t.matchId, t.createdAt),
    check('balls_is_legal_check', sql`${t.isLegal} IN (0, 1)`),
    check('balls_is_boundary_check', sql`${t.isBoundary} IN (0, 1)`),
    check('balls_is_wicket_check', sql`${t.isWicket} IN (0, 1)`),
    check('balls_extra_type_check', sql`${t.extraType} IN ('none', 'wide', 'noball', 'bye', 'legbye')`),
  ]
);

// ============================================================
// 10. predictions
// ============================================================
export const predictions = sqliteTable(
  'predictions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    inningsNumber: integer('innings_number').notNull(),
    overNumber: integer('over_number').notNull(),
    bucket: text('bucket', { enum: PREDICTION_BUCKETS }).notNull(),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('predictions_user_id_match_id_innings_number_over_number_key').on(
      t.userId,
      t.matchId,
      t.inningsNumber,
      t.overNumber
    ),
    index('predictions_match_id_innings_number_over_number_idx').on(
      t.matchId,
      t.inningsNumber,
      t.overNumber
    ),
    index('predictions_user_id_match_id_idx').on(t.userId, t.matchId),
    check('predictions_bucket_check', sql`${t.bucket} IN ('0-5', '6-10', '11+')`),
  ]
);

// ============================================================
// 11. prediction_results
// ============================================================
export const predictionResults = sqliteTable(
  'prediction_results',
  {
    id: text('id').primaryKey(),
    predictionId: text('prediction_id')
      .notNull()
      .references(() => predictions.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    actualRuns: integer('actual_runs').notNull(),
    actualBucket: text('actual_bucket', { enum: PREDICTION_BUCKETS }).notNull(),
    pointsAwarded: integer('points_awarded').notNull(),
    scoredAt: text('scored_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('prediction_results_prediction_id_key').on(t.predictionId),
    check('prediction_results_actual_bucket_check', sql`${t.actualBucket} IN ('0-5', '6-10', '11+')`),
  ]
);

// ============================================================
// 12. chat_messages
// ============================================================
export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    userName: text('user_name').notNull(),
    content: text('content').notNull(),
    moderationStatus: text('moderation_status', { enum: MODERATION_STATUSES })
      .notNull()
      .default('allowed'),
    moderationReason: text('moderation_reason'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    index('chat_messages_match_id_moderation_status_created_at_idx').on(
      t.matchId,
      t.moderationStatus,
      t.createdAt
    ),
    check('chat_messages_moderation_status_check', sql`${t.moderationStatus} IN ('allowed', 'blocked')`),
  ]
);

// ============================================================
// 13. ai_commentaries
// ============================================================
export const aiCommentaries = sqliteTable(
  'ai_commentaries',
  {
    id: text('id').primaryKey(),
    ballId: text('ball_id')
      .notNull()
      .references(() => balls.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    text: text('text').notNull(),
    provider: text('provider').notNull().default('gemini'),
    status: text('status', { enum: COMMENTARY_STATUSES }).notNull().default('pending'),
    error: text('error'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    uniqueIndex('ai_commentaries_ball_id_key').on(t.ballId),
    check(
      'ai_commentaries_status_check',
      sql`${t.status} IN ('pending', 'generated', 'fallback', 'unavailable')`
    ),
  ]
);

// ============================================================
// 14. match_events
// ============================================================
export const matchEvents = sqliteTable(
  'match_events',
  {
    id: text('id').primaryKey(),
    matchId: text('match_id')
      .notNull()
      .references(() => matches.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    type: text('type').notNull(),
    severity: text('severity').notNull().default('info'),
    message: text('message').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown> | null>(),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [
    index('match_events_match_id_created_at_idx').on(t.matchId, t.createdAt),
    index('match_events_severity_created_at_idx').on(t.severity, t.createdAt),
  ]
);

// ============================================================
// 15. ai_conversations
// ============================================================
export const aiConversations = sqliteTable(
  'ai_conversations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    // Intentionally nullable with no FK constraint (matches original Prisma schema)
    matchId: text('match_id'),
    title: text('title').notNull().default('New Cricket Chat'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
    updatedAt: text('updated_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [index('ai_conversations_user_id_updated_at_idx').on(t.userId, t.updatedAt)]
);

// ============================================================
// 16. ai_messages
// ============================================================
export const aiMessages = sqliteTable(
  'ai_messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade', onUpdate: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    citations: text('citations', { mode: 'json' }).$type<unknown[] | null>(),
    toolsUsed: text('tools_used', { mode: 'json' }).$type<string[] | null>(),
    provider: text('provider'),
    groundingStatus: text('grounding_status'),
    asOfSeq: integer('as_of_seq'),
    createdAt: text('created_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [index('ai_messages_conversation_id_created_at_idx').on(t.conversationId, t.createdAt)]
);

// ============================================================
// 17. revoked_tokens
// ============================================================
export const revokedTokens = sqliteTable(
  'revoked_tokens',
  {
    jti: text('jti').primaryKey(),
    expiresAt: text('expires_at').notNull(),
    revokedAt: text('revoked_at').notNull().default(NOW_ISO_SQL),
  },
  (t) => [index('revoked_tokens_expires_at_idx').on(t.expiresAt)]
);

export const schema = {
  users,
  series,
  teams,
  players,
  standings,
  providerSyncLogs,
  matches,
  innings,
  balls,
  predictions,
  predictionResults,
  chatMessages,
  aiCommentaries,
  matchEvents,
  aiConversations,
  aiMessages,
  revokedTokens,
};
