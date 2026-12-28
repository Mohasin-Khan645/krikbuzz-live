import { and, eq } from 'drizzle-orm';
import type { Env } from '../types/env.js';
import { createDb, generateId, nowIso } from '../db/index.js';
import { matches, series, teams } from '../db/schema.js';
import { cacheDelPrefix } from '../utils/cache.js';
import { withCoordinatorLock } from '../utils/coordinator.js';
import { getCricketDataProvider } from '../providers/index.js';
import type {
  CricketDataProvider,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
} from '../providers/cricketDataProvider.js';

async function logSync(
  env: Env,
  params: {
    providerName: string;
    syncType: string;
    status: 'ok' | 'skipped' | 'error';
    recordsProcessed: number;
    durationMs: number;
    errorMessage?: string;
  }
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO provider_sync_logs (id, provider_name, sync_type, status, records_processed, duration_ms, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      generateId(),
      params.providerName,
      params.syncType,
      params.status,
      params.recordsProcessed,
      params.durationMs,
      params.errorMessage ?? null,
      nowIso()
    )
    .run()
    .catch(() => {});
}

async function upsertTeam(
  env: Env,
  providerName: string,
  team: { providerId: string; name: string; shortName: string; flagCode?: string; country?: string; isInternational?: boolean }
): Promise<string> {
  const now = nowIso();
  const id = `team-${team.shortName.toLowerCase()}`;
  await env.DB.prepare(
    `INSERT INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(short_name) DO UPDATE SET
       name = excluded.name,
       provider_name = excluded.provider_name,
       provider_id = excluded.provider_id,
       updated_at = excluded.updated_at`
  )
    .bind(
      id,
      team.name,
      team.shortName,
      team.flagCode ?? '',
      team.country ?? null,
      team.isInternational === false ? 0 : 1,
      providerName,
      team.providerId,
      now,
      now
    )
    .run();
  const row = await env.DB.prepare(`SELECT id FROM teams WHERE short_name = ? LIMIT 1`)
    .bind(team.shortName)
    .first<{ id: string }>();
  return row?.id ?? id;
}

async function upsertSeriesFromDTO(env: Env, providerName: string, dto: ProviderSeriesDTO): Promise<string> {
  const now = nowIso();
  const id = `${providerName}-series-${dto.providerId}`.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  await env.DB.prepare(
    `INSERT INTO series (
       id, name, short_name, category, format, start_date, end_date, status, is_popular, is_demo,
       provider_name, provider_id, last_synced_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
     ON CONFLICT(provider_name, provider_id) DO UPDATE SET
       name = excluded.name,
       short_name = excluded.short_name,
       category = excluded.category,
       format = excluded.format,
       start_date = excluded.start_date,
       end_date = excluded.end_date,
       status = excluded.status,
       is_popular = excluded.is_popular,
       last_synced_at = excluded.last_synced_at,
       updated_at = excluded.updated_at`
  )
    .bind(
      id,
      dto.name,
      dto.shortName,
      dto.category,
      dto.format,
      dto.startDate ?? null,
      dto.endDate ?? null,
      dto.status,
      dto.isPopular ? 1 : 0,
      providerName,
      dto.providerId,
      now,
      now,
      now
    )
    .run();
  const row = await env.DB.prepare(`SELECT id FROM series WHERE provider_name = ? AND provider_id = ? LIMIT 1`)
    .bind(providerName, dto.providerId)
    .first<{ id: string }>();
  return row?.id ?? id;
}

async function upsertStandingsFromDTO(
  env: Env,
  providerName: string,
  seriesId: string,
  rows: ProviderStandingDTO[]
): Promise<number> {
  const now = nowIso();
  let count = 0;
  for (const row of rows) {
    const teamId = await upsertTeam(env, providerName, row.team);
    await env.DB.prepare(
      `INSERT INTO standings (id, series_id, team_id, group_name, played, won, lost, tied, no_result, points, net_run_rate, position, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(series_id, team_id, group_name) DO UPDATE SET
         played = excluded.played, won = excluded.won, lost = excluded.lost, tied = excluded.tied,
         no_result = excluded.no_result, points = excluded.points, net_run_rate = excluded.net_run_rate,
         position = excluded.position, updated_at = excluded.updated_at`
    )
      .bind(
        generateId(),
        seriesId,
        teamId,
        row.groupName,
        row.played,
        row.won,
        row.lost,
        row.tied,
        row.noResult,
        row.points,
        row.netRunRate,
        row.position,
        now
      )
      .run();
    count += 1;
  }
  return count;
}

export async function upsertMatchFromDTO(env: Env, providerName: string, dto: ProviderMatchDTO): Promise<string> {
  const db = createDb(env.DB);
  await upsertTeam(env, providerName, dto.teamA);
  if (dto.teamB.shortName !== dto.teamA.shortName) {
    await upsertTeam(env, providerName, dto.teamB);
  }

  let seriesId: string | null = null;
  if (dto.seriesProviderId) {
    const cleanName = dto.seriesName?.trim() || '';
    const existingSeries = (
      await db
        .select({ id: series.id, name: series.name })
        .from(series)
        .where(and(eq(series.providerName, providerName), eq(series.providerId, dto.seriesProviderId)))
        .limit(1)
    )[0];
    if (existingSeries) {
      seriesId = existingSeries.id;
      if (cleanName && (/^\d{4}(?:-\d{2,4})?$/.test(existingSeries.name.trim()) || existingSeries.name === 'CricketData.org Feed')) {
        await env.DB.prepare(`UPDATE series SET name = ?, short_name = ?, last_synced_at = ?, updated_at = ? WHERE id = ?`)
          .bind(cleanName, cleanName.slice(0, 28), nowIso(), nowIso(), existingSeries.id)
          .run();
      }
    } else if (cleanName) {
      seriesId = await upsertSeriesFromDTO(env, providerName, {
        providerId: dto.seriesProviderId,
        name: cleanName,
        shortName: cleanName.slice(0, 28),
        category: dto.category,
        format: dto.format,
        status: dto.status === 'live' ? 'live' : dto.status === 'upcoming' ? 'upcoming' : 'completed',
      });
    }
  }

  const existing = (
    await db
      .select({ id: matches.id, metadata: matches.metadata, isDemo: matches.isDemo, startedAt: matches.startedAt, completedAt: matches.completedAt })
      .from(matches)
      .where(and(eq(matches.providerName, providerName), eq(matches.providerId, dto.providerId)))
      .limit(1)
  )[0];

  // Never overwrite simulated demo matches via external sync
  if (existing?.isDemo) {
    return existing.id;
  }

  let existingMeta: Record<string, unknown> = {};
  if (existing?.metadata) {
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

  const nextMeta: Record<string, unknown> = {
    ...existingMeta,
    sourceType: providerName === 'cricketdata' || providerName === 'cricapi' ? 'CRICKETDATA' : existingMeta.sourceType ?? 'ADMIN_MANAGED',
    bbbEnabled: dto.bbbEnabled ?? existingMeta.bbbEnabled ?? false,
    fantasyEnabled: dto.fantasyEnabled ?? existingMeta.fantasyEnabled ?? false,
    hasSquad: dto.hasSquad ?? existingMeta.hasSquad ?? false,
    ...(dto.statusText ? { statusText: dto.statusText } : {}),
    ...(dto.scoreSummary && dto.scoreSummary.length > 0 ? { scoreSummary: dto.scoreSummary } : {}),
  };

  const now = nowIso();
  const deterministicId = `${providerName}-${dto.providerId}`.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
  const id = existing?.id ?? deterministicId;

  await env.DB.prepare(
    `INSERT INTO matches (
       id, title, series_id, series_name, category, match_number, venue, format, overs_limit, is_demo,
       status, scheduled_at, started_at, completed_at,
       team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag,
       toss_winner, toss_decision, result_text, target_runs, provider_name, provider_id,
       metadata, last_synced_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider_name, provider_id) DO UPDATE SET
       title = excluded.title,
       series_id = COALESCE(excluded.series_id, matches.series_id),
       series_name = excluded.series_name,
       category = excluded.category,
       venue = excluded.venue,
       format = excluded.format,
       overs_limit = excluded.overs_limit,
       status = excluded.status,
       scheduled_at = COALESCE(excluded.scheduled_at, matches.scheduled_at),
       started_at = COALESCE(matches.started_at, excluded.started_at),
       completed_at = COALESCE(matches.completed_at, excluded.completed_at),
       team_a_name = excluded.team_a_name,
       team_a_short = excluded.team_a_short,
       team_b_name = excluded.team_b_name,
       team_b_short = excluded.team_b_short,
       result_text = excluded.result_text,
       metadata = excluded.metadata,
       last_synced_at = excluded.last_synced_at,
       updated_at = excluded.updated_at`
  )
    .bind(
      id,
      dto.title,
      seriesId,
      dto.seriesName,
      dto.category,
      dto.matchNumber ?? null,
      dto.venue,
      dto.format,
      dto.oversLimit,
      dto.status,
      dto.scheduledAt ?? null,
      dto.startedAt ?? existing?.startedAt ?? (dto.status === 'live' ? now : null),
      dto.completedAt ?? existing?.completedAt ?? null,
      dto.teamA.name,
      dto.teamA.shortName,
      dto.teamA.flagCode ?? dto.teamA.shortName.slice(0, 2),
      dto.teamB.name,
      dto.teamB.shortName,
      dto.teamB.flagCode ?? dto.teamB.shortName.slice(0, 2),
      dto.tossWinner ?? 'TBD',
      dto.tossDecision ?? 'TBD',
      dto.resultText ?? null,
      dto.targetRuns ?? null,
      providerName,
      dto.providerId,
      JSON.stringify(nextMeta),
      now,
      now,
      now
    )
    .run();

  return id;
}

export async function syncCurrentMatchesOnly(
  env: Env,
  overrideProvider?: CricketDataProvider
): Promise<{ status: 'ok' | 'skipped' | 'error'; processed: number; reason?: string }> {
  const provider = overrideProvider ?? getCricketDataProvider(env);
  if (!provider.isConfigured()) {
    return { status: 'skipped', processed: 0, reason: provider.getStatus().reason };
  }

  const locked = await withCoordinatorLock(env, 'sync:lock:currentMatches', 60_000, async () => {
    const start = Date.now();
    let processed = 0;
    try {
      const liveMatches = await provider.getLiveMatches();
      for (const lm of liveMatches) {
        await upsertMatchFromDTO(env, provider.name, lm);
        processed += 1;
      }
      cacheDelPrefix('matches:');
      await logSync(env, {
        providerName: provider.name,
        syncType: 'currentMatches',
        status: 'ok',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
      });
      return processed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await logSync(env, {
        providerName: provider.name,
        syncType: 'currentMatches',
        status: 'error',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
        errorMessage: msg,
      });
      throw err;
    }
  });

  if (!locked.acquired) {
    return { status: 'skipped', processed: 0, reason: 'Another worker holds the sync lock' };
  }
  return { status: 'ok', processed: locked.result ?? 0 };
}

export async function syncDiscoveryMatches(
  env: Env,
  overrideProvider?: CricketDataProvider
): Promise<{
  status: 'ok' | 'skipped' | 'error';
  processed: number;
  liveFetched: number;
  fixturesFetched: number;
  reason?: string;
}> {
  const provider = overrideProvider ?? getCricketDataProvider(env);
  if (!provider.isConfigured()) {
    return { status: 'skipped', processed: 0, liveFetched: 0, fixturesFetched: 0, reason: provider.getStatus().reason };
  }

  const locked = await withCoordinatorLock(env, 'sync:lock:discovery', 60_000, async () => {
    const start = Date.now();
    const seen = new Set<string>();
    let liveFetched = 0;
    let fixturesFetched = 0;
    const errors: string[] = [];

    try {
      const liveMatches = await provider.getLiveMatches();
      liveFetched = liveMatches.length;
      for (const lm of liveMatches) {
        await upsertMatchFromDTO(env, provider.name, lm);
        seen.add(lm.providerId);
      }
    } catch (err) {
      errors.push(`currentMatches: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const fixtures = await provider.getFixtures();
      fixturesFetched = fixtures.length;
      for (const fx of fixtures) {
        if (seen.has(fx.providerId)) continue;
        await upsertMatchFromDTO(env, provider.name, fx);
        seen.add(fx.providerId);
      }
    } catch (err) {
      errors.push(`matches: ${err instanceof Error ? err.message : String(err)}`);
    }

    cacheDelPrefix('matches:');
    cacheDelPrefix('series:');

    const status = seen.size > 0 ? 'ok' : errors.length > 0 ? 'error' : 'ok';
    await logSync(env, {
      providerName: provider.name,
      syncType: 'discovery',
      status,
      recordsProcessed: seen.size,
      durationMs: Date.now() - start,
      errorMessage: errors.length > 0 ? errors.join(' | ') : undefined,
    });

    if (status === 'error') throw new Error(errors.join(' | '));
    return {
      processed: seen.size,
      liveFetched,
      fixturesFetched,
      reason: errors.length > 0 ? errors.join(' | ') : undefined,
    };
  });

  if (!locked.acquired) {
    return {
      status: 'skipped',
      processed: 0,
      liveFetched: 0,
      fixturesFetched: 0,
      reason: 'Another worker holds the sync lock',
    };
  }
  return {
    status: 'ok',
    processed: locked.result?.processed ?? 0,
    liveFetched: locked.result?.liveFetched ?? 0,
    fixturesFetched: locked.result?.fixturesFetched ?? 0,
    reason: locked.result?.reason,
  };
}

export async function runProviderSyncCycle(
  env: Env,
  overrideProvider?: CricketDataProvider
): Promise<{ status: 'ok' | 'skipped' | 'error'; processed: number; reason?: string }> {
  const provider = overrideProvider ?? getCricketDataProvider(env);
  if (!provider.isConfigured()) {
    return { status: 'skipped', processed: 0, reason: provider.getStatus().reason };
  }

  const locked = await withCoordinatorLock(env, 'sync:lock:full', 60_000, async () => {
    const start = Date.now();
    let processed = 0;
    try {
      const seriesList = await provider.getSeries();
      for (const s of seriesList) {
        const savedId = await upsertSeriesFromDTO(env, provider.name, s);
        processed += 1;
        const standingRows = await provider.getSeriesStandings(s.providerId);
        if (standingRows.length > 0) {
          processed += await upsertStandingsFromDTO(env, provider.name, savedId, standingRows);
        }
      }

      const fixtures = await provider.getFixtures();
      for (const m of fixtures) {
        await upsertMatchFromDTO(env, provider.name, m);
        processed += 1;
      }

      const liveMatches = await provider.getLiveMatches();
      for (const lm of liveMatches) {
        await upsertMatchFromDTO(env, provider.name, lm);
        processed += 1;
      }

      cacheDelPrefix('matches:');
      cacheDelPrefix('series:');
      await logSync(env, {
        providerName: provider.name,
        syncType: 'full',
        status: 'ok',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
      });
      return processed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await logSync(env, {
        providerName: provider.name,
        syncType: 'full',
        status: 'error',
        recordsProcessed: processed,
        durationMs: Date.now() - start,
        errorMessage: msg,
      });
      throw err;
    }
  });

  if (!locked.acquired) {
    return { status: 'skipped', processed: 0, reason: 'Another worker holds the sync lock' };
  }
  return { status: 'ok', processed: locked.result ?? 0 };
}
