import { Hono } from 'hono';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppEnv } from '../types/hono.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { aiCommentaries, balls, innings, matchEvents, matches, providerSyncLogs, users } from '../db/schema.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { getCricketDataProvider } from '../providers/index.js';
import { getGeminiConfigStatus } from '../services/aiService.js';
import { ExtraType } from '../services/cricketEngine.js';
import { recordManualDelivery } from '../services/deliveryService.js';
import { resolveSourceType } from '../services/matchService.js';
import { runProviderSyncCycle, syncCurrentMatchesOnly, syncDiscoveryMatches } from '../services/syncService.js';
import { cacheDelPrefix } from '../utils/cache.js';
import { getAiTelemetry, getProviderQuotaStatus } from '../utils/coordinator.js';
import { HttpError, parseJsonBody } from '../utils/http.js';
import { broadcastMatchEvent, getMatchRoomState } from '../utils/realtime.js';

export const adminRouter = new Hono<AppEnv>();

let bootTimeMs: number | null = null;
function getUptimeSeconds(): number {
  const now = Date.now();
  if (bootTimeMs === null) bootTimeMs = now;
  return Math.max(0, Math.floor((now - bootTimeMs) / 1000));
}

adminRouter.use('/admin/*', requireAuth, requireRole('admin'));

const createFixtureSchema = z.object({
  title: z.string().trim().min(3).max(160).optional(),
  teamAName: z.string().trim().min(2).max(80),
  teamAShort: z.string().trim().min(2).max(6),
  teamBName: z.string().trim().min(2).max(80),
  teamBShort: z.string().trim().min(2).max(6),
  venue: z.string().trim().min(2).max(120).default('Venue TBA'),
  seriesName: z.string().trim().min(2).max(120).default('Krikbuzz Live Fixtures'),
  category: z.enum(['international', 'league', 'domestic']).default('international'),
  format: z.enum(['T20', 'ODI', 'Test', 'T10']).default('T20'),
  oversLimit: z.coerce.number().int().min(1).max(90).default(20),
  matchNumber: z.string().trim().max(40).optional(),
  scheduledAt: z.string().datetime({ offset: true }),
  tossWinner: z.string().trim().max(80).optional(),
  tossDecision: z.enum(['bat', 'bowl', 'TBD']).optional(),
});

const updateStatusSchema = z.object({
  status: z.enum(['upcoming', 'live', 'completed', 'abandoned', 'cancelled', 'postponed']),
  resultText: z.string().trim().max(200).nullable().optional(),
  tossWinner: z.string().trim().max(80).optional(),
  tossDecision: z.enum(['bat', 'bowl', 'TBD']).optional(),
  battingFirstShort: z.string().trim().max(6).optional(),
});

const manualDeliverySchema = z.object({
  striker: z.string().trim().min(1).max(80),
  nonStriker: z.string().trim().min(1).max(80),
  bowler: z.string().trim().min(1).max(80),
  runsOffBat: z.number().int().min(0).max(6),
  extraType: z.enum(['none', 'wide', 'noball', 'bye', 'legbye']).default('none'),
  extraRuns: z.number().int().min(0).max(6).default(0),
  isWicket: z.boolean().default(false),
  wicketType: z
    .enum(['bowled', 'caught', 'lbw', 'caught behind', 'stumped', 'run out', 'hit wicket'])
    .nullable()
    .optional(),
  expectedSeq: z.number().int().nonnegative().optional(),
});

adminRouter.get('/admin/overview', async (c) => {
  const db = createDb(c.env.DB);
  const [matchRows, userCnt, recentEvents, recentErrors, commentaryRows] = await Promise.all([
    db.select().from(matches).orderBy(desc(matches.updatedAt)),
    db.select({ cnt: sql<number>`COUNT(*)` }).from(users),
    db.select().from(matchEvents).orderBy(desc(matchEvents.createdAt)).limit(25),
    db
      .select()
      .from(matchEvents)
      .where(inArray(matchEvents.severity, ['warn', 'error']))
      .orderBy(desc(matchEvents.createdAt))
      .limit(15),
    db
      .select({ status: aiCommentaries.status, cnt: sql<number>`COUNT(*)` })
      .from(aiCommentaries)
      .groupBy(aiCommentaries.status),
  ]);

  const demoId = c.env.DEMO_MATCH_ID || 'demo';
  const demoMatch = matchRows.find((m) => m.id === demoId) ?? matchRows[0] ?? null;
  const latestBall = demoMatch
    ? (
        await db
          .select({ seq: balls.seq, createdAt: balls.createdAt })
          .from(balls)
          .where(eq(balls.matchId, demoMatch.id))
          .orderBy(desc(balls.seq))
          .limit(1)
      )[0] ?? null
    : null;

  const secondsSinceLastBall = latestBall
    ? Math.floor((Date.now() - Date.parse(latestBall.createdAt)) / 1000)
    : null;

  const roomState = demoMatch ? await getMatchRoomState(c.env, demoMatch.id).catch(() => null) : null;

  await c.env.DB.prepare('SELECT 1').first();

  return c.json({
    system: {
      status: 'ok',
      uptimeSeconds: getUptimeSeconds(),
      nodeVersion: 'cloudflare-workers',
      eventBusMode: 'durable-object',
      aiConfigured: Boolean(c.env.GEMINI_API_KEY?.trim()),
      aiModel: c.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      simulatorIntervalMs: 0,
    },
    simulator: {
      healthy: secondsSinceLastBall !== null && secondsSinceLastBall <= 60,
      secondsSinceLastBall,
      latestSeq: demoMatch?.currentSeq ?? 0,
      lastBallAt: latestBall?.createdAt ?? null,
    },
    realtime: {
      totalConnected: roomState?.onlineCount ?? 0,
      byMatch: demoMatch && roomState ? { [demoMatch.id]: roomState.onlineCount } : {},
    },
    users: { total: Number(userCnt[0]?.cnt ?? 0) },
    matches: matchRows.map((m) => ({
      id: m.id,
      title: m.title,
      status: m.status,
      isDemo: m.isDemo,
      providerName: m.providerName,
      sourceType: resolveSourceType(m),
      teamAShort: m.teamAShort,
      teamBShort: m.teamBShort,
      scheduledAt: m.scheduledAt,
      currentSeq: m.currentSeq,
      currentInnings: m.currentInnings,
      cycleCount: m.cycleCount,
      updatedAt: m.updatedAt,
    })),
    commentaryStats: commentaryRows.reduce<Record<string, number>>((acc, row) => {
      acc[row.status] = Number(row.cnt);
      return acc;
    }, {}),
    recentEvents,
    recentErrors,
  });
});

adminRouter.post('/admin/matches', async (c) => {
  const body = createFixtureSchema.parse(await parseJsonBody(c.req.raw));
  const teamAShort = body.teamAShort.toUpperCase();
  const teamBShort = body.teamBShort.toUpperCase();
  if (teamAShort === teamBShort) {
    throw new HttpError(400, 'Participating teams must be different.');
  }

  const scheduledDate = new Date(body.scheduledAt);
  if (Number.isNaN(scheduledDate.getTime())) {
    throw new HttpError(400, 'Invalid scheduledAt timestamp.');
  }

  const slug = `${teamAShort}-vs-${teamBShort}-${scheduledDate.getTime()}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-');
  const id = `admin-${slug}`;
  const title = body.title || `${body.teamAName} vs ${body.teamBName}`;
  const now = nowIso();
  const isIntl = body.category === 'international' ? 1 : 0;
  const user = c.get('user')!;

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO teams (id, name, short_name, flag_code, is_international, provider_name, provider_id, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, 'admin', ?, ?, ?)
       ON CONFLICT(short_name) DO NOTHING`
    ).bind(`team-${teamAShort.toLowerCase()}`, body.teamAName, teamAShort, isIntl, teamAShort.toLowerCase(), now, now),
    c.env.DB.prepare(
      `INSERT INTO teams (id, name, short_name, flag_code, is_international, provider_name, provider_id, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, 'admin', ?, ?, ?)
       ON CONFLICT(short_name) DO NOTHING`
    ).bind(`team-${teamBShort.toLowerCase()}`, body.teamBName, teamBShort, isIntl, teamBShort.toLowerCase(), now, now),
    c.env.DB.prepare(
      `INSERT INTO matches (
         id, title, series_name, category, match_number, venue, format, overs_limit, is_demo,
         status, scheduled_at, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
         toss_winner, toss_decision, provider_name, provider_id, metadata, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'upcoming', ?, ?, ?, '', ?, ?, '', ?, ?, 'admin', ?, ?, ?, ?)`
    ).bind(
      id,
      title,
      body.seriesName,
      body.category,
      body.matchNumber ?? null,
      body.venue,
      body.format,
      body.oversLimit,
      scheduledDate.toISOString(),
      body.teamAName,
      teamAShort,
      body.teamBName,
      teamBShort,
      body.tossWinner || 'TBD',
      body.tossDecision || 'TBD',
      slug,
      JSON.stringify({ sourceType: 'ADMIN_MANAGED', statusText: 'Scheduled' }),
      now,
      now
    ),
    c.env.DB.prepare(
      `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
       VALUES (?, ?, 'fixture_created', 'info', ?, ?)`
    ).bind(generateId(), id, `Admin ${user.email} created upcoming fixture ${title}.`, now),
  ]);

  const db = createDb(c.env.DB);
  const created = (await db.select().from(matches).where(eq(matches.id, id)).limit(1))[0];
  cacheDelPrefix('matches:');
  return c.json({ match: created }, 201);
});

adminRouter.patch('/admin/matches/:id/status', async (c) => {
  const matchId = c.req.param('id');
  const body = updateStatusSchema.parse(await parseJsonBody(c.req.raw));
  const db = createDb(c.env.DB);

  const existing = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
  if (!existing) throw new HttpError(404, 'Match not found');

  const existingInnings = await db.select().from(innings).where(eq(innings.matchId, matchId));
  const now = nowIso();
  let existingMeta: Record<string, unknown> = {};
  if (existing.metadata) {
    if (typeof existing.metadata === 'object') {
      existingMeta = existing.metadata as Record<string, unknown>;
    } else if (typeof existing.metadata === 'string') {
      try {
        existingMeta = JSON.parse(existing.metadata) as Record<string, unknown>;
      } catch {
        existingMeta = {};
      }
    }
  }
  const statusText =
    body.resultText !== undefined
      ? body.resultText ?? body.status
      : body.status === 'live'
        ? 'In progress'
        : body.status === 'upcoming'
          ? 'Scheduled'
          : body.status;

  const stmts: D1PreparedStatement[] = [];
  if (body.status === 'live' && existingInnings.length === 0) {
    const battingFirst =
      body.battingFirstShort?.toUpperCase() === existing.teamBShort
        ? existing.teamBShort
        : existing.teamAShort;
    const bowlingFirst = battingFirst === existing.teamAShort ? existing.teamBShort : existing.teamAShort;
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at)
         VALUES (?, ?, 1, ?, ?, 'active', ?)
         ON CONFLICT(match_id, innings_number) DO NOTHING`
      ).bind(generateId(), matchId, battingFirst, bowlingFirst, now)
    );
  }

  const startedAt = body.status === 'live' ? existing.startedAt ?? now : existing.startedAt;
  const completedAt =
    body.status === 'completed' || body.status === 'abandoned' || body.status === 'cancelled'
      ? existing.completedAt ?? now
      : existing.completedAt;
  const tossWinner = body.tossWinner !== undefined ? body.tossWinner : existing.tossWinner;
  const tossDecision = body.tossDecision !== undefined ? body.tossDecision : existing.tossDecision;
  const resultText = body.resultText !== undefined ? body.resultText : existing.resultText;

  stmts.push(
    c.env.DB.prepare(
      `UPDATE matches SET status = ?, started_at = ?, completed_at = ?, toss_winner = ?, toss_decision = ?,
       result_text = ?, metadata = ?, updated_at = ? WHERE id = ?`
    ).bind(
      body.status,
      startedAt,
      completedAt,
      tossWinner,
      tossDecision,
      resultText,
      JSON.stringify({ ...existingMeta, statusText }),
      now,
      matchId
    ),
    c.env.DB.prepare(
      `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
       VALUES (?, ?, 'match_status_change', 'info', ?, ?)`
    ).bind(
      generateId(),
      matchId,
      `Admin ${c.get('user')!.email} changed ${existing.title} status ${existing.status} -> ${body.status}.`,
      now
    )
  );

  await c.env.DB.batch(stmts);
  const updated = (await db.select().from(matches).where(eq(matches.id, matchId)).limit(1))[0];
  cacheDelPrefix('matches:');
  cacheDelPrefix('series:');

  // Broadcast durable match_status update via MatchRoomDO
  await broadcastMatchEvent(c.env, matchId, {
    type: 'match_status',
    matchId,
    data: { status: body.status, statusText, resultText, updatedAt: now },
  });

  return c.json({ match: updated });
});

adminRouter.post('/admin/matches/:id/deliveries', async (c) => {
  const body = manualDeliverySchema.parse(await parseJsonBody(c.req.raw));
  const result = await recordManualDelivery(
    c.env,
    c.req.param('id'),
    {
      ...body,
      extraType: body.extraType as ExtraType,
      actorEmail: c.get('user')?.email,
    },
    c.executionCtx
  );
  return c.json(result, 201);
});

adminRouter.get('/admin/ai', async (c) => {
  const db = createDb(c.env.DB);
  const cfg = getGeminiConfigStatus(c.env);
  const [telemetry, commentaryRows] = await Promise.all([
    getAiTelemetry(c.env),
    db
      .select({ status: aiCommentaries.status, cnt: sql<number>`COUNT(*)` })
      .from(aiCommentaries)
      .groupBy(aiCommentaries.status),
  ]);

  return c.json({
    model: cfg.model,
    enabled: cfg.enabled,
    configured: cfg.configured && cfg.keyValidFormat,
    ...telemetry,
    commentaryBreakdown: commentaryRows.reduce<Record<string, number>>((acc, row) => {
      acc[row.status] = Number(row.cnt);
      return acc;
    }, {}),
  });
});

adminRouter.get('/admin/provider', async (c) => {
  const db = createDb(c.env.DB);
  const provider = getCricketDataProvider(c.env);
  const status = provider.getStatus();

  const [quota, lastSuccessRows, lastErrorRows, providerMatchRows] = await Promise.all([
    getProviderQuotaStatus(c.env, provider.name === 'none' ? 'cricketdata' : provider.name),
    db
      .select()
      .from(providerSyncLogs)
      .where(eq(providerSyncLogs.status, 'ok'))
      .orderBy(desc(providerSyncLogs.createdAt))
      .limit(1),
    db
      .select()
      .from(providerSyncLogs)
      .where(eq(providerSyncLogs.status, 'error'))
      .orderBy(desc(providerSyncLogs.createdAt))
      .limit(1),
    db
      .select({ id: matches.id, title: matches.title, status: matches.status, metadata: matches.metadata })
      .from(matches)
      .where(inArray(matches.providerName, ['cricketdata', 'cricapi']))
      .orderBy(desc(matches.updatedAt))
      .limit(50),
  ]);

  const bbbMatches = providerMatchRows.map((m) => {
    let bbbEnabled = false;
    if (m.metadata) {
      if (typeof m.metadata === 'object') {
        bbbEnabled = Boolean((m.metadata as { bbbEnabled?: boolean }).bbbEnabled);
      } else if (typeof m.metadata === 'string') {
        try {
          bbbEnabled = Boolean((JSON.parse(m.metadata) as { bbbEnabled?: boolean }).bbbEnabled);
        } catch {
          bbbEnabled = false;
        }
      }
    }
    return { id: m.id, title: m.title, status: m.status, bbbEnabled };
  });

  const lastSuccess = lastSuccessRows[0];
  const lastError = lastErrorRows[0];

  return c.json({
    provider: {
      name: status.name,
      enabled: status.configured,
      mode: c.env.CRICKET_SYNC_ENABLED === 'true' ? 'auto+manual' : 'manual-only',
      syncIntervalMs: 3_600_000,
      reason: status.reason ?? null,
    },
    quota,
    lastSuccess: lastSuccess
      ? {
          syncType: lastSuccess.syncType,
          recordsProcessed: lastSuccess.recordsProcessed,
          durationMs: lastSuccess.durationMs,
          at: lastSuccess.createdAt,
        }
      : null,
    lastError: lastError
      ? {
          syncType: lastError.syncType,
          message: lastError.errorMessage,
          at: lastError.createdAt,
        }
      : null,
    matches: {
      total: bbbMatches.length,
      bbbEnabledCount: bbbMatches.filter((m) => m.bbbEnabled).length,
      items: bbbMatches.slice(0, 10),
    },
  });
});

adminRouter.post('/admin/provider/sync', async (c) => {
  const rawBody = await parseJsonBody(c.req.raw);
  const { scope } = z
    .object({
      scope: z.enum(['currentMatches', 'discovery', 'full']).optional().default('discovery'),
    })
    .parse(rawBody ?? {});

  const provider = getCricketDataProvider(c.env);
  if (!provider.isConfigured()) {
    return c.json({ error: provider.getStatus().reason || 'Provider is not configured.' }, 400);
  }

  const result =
    scope === 'full'
      ? await runProviderSyncCycle(c.env, provider)
      : scope === 'currentMatches'
        ? await syncCurrentMatchesOnly(c.env, provider)
        : await syncDiscoveryMatches(c.env, provider);

  const demoId = c.env.DEMO_MATCH_ID || 'demo';
  await c.env.DB.prepare(
    `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
     VALUES (?, ?, 'provider_sync', ?, ?, ?)`
  )
    .bind(
      generateId(),
      demoId,
      result.status === 'error' ? 'error' : 'info',
      `Admin ${c.get('user')!.email} triggered ${scope} provider sync (${result.status}, ${result.processed} records).`,
      nowIso()
    )
    .run()
    .catch(() => {});

  return c.json({ scope, ...result });
});
