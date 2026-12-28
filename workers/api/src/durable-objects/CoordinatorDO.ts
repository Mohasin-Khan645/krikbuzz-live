import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types/env.js';
import type { AiRequestCategory, SearchGroundingStatus } from '../types/realtime.js';

const AI_WINDOW_MS = 60_000;
const AI_LEASE_TTL_MS = 45_000;
const CLEANUP_ALARM_INTERVAL_MS = 5 * 60_000; // 5 minutes
const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 120_000;
const DEFAULT_COOLDOWN_MS = 15_000;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
  count: number;
}

export interface AcquireAiSlotResult {
  allowed: boolean;
  leaseId?: string;
  reason?: 'ok' | 'cooldown' | 'concurrency_limit' | 'budget_exhausted' | 'reserved_for_priority';
  retryAfterSeconds: number;
  rpmUsed: number;
  inFlight: number;
}

export interface QuotaReserveResult {
  allowed: boolean;
  usedToday: number;
  hardLimit: number;
  remaining: number;
  reason?: string;
}

export interface LockResult {
  acquired: boolean;
  token?: string;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function nextUtcMidnightMs(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 5);
}

function clampCooldownMs(retryAfterSeconds?: number): number {
  if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(retryAfterSeconds * 1000)));
  }
  return DEFAULT_COOLDOWN_MS;
}

/**
 * Strongly consistent SQLite-backed Durable Object replacing Redis Lua scripts for:
 *  - Sliding-window rate limits (chat, auth, ask, predictions, ai)
 *  - Priority-aware Gemini AI RPM budget, concurrency leases, and cooldowns
 *  - Atomic CricketData daily hard-quota tracking & monotonic reconciliation
 *  - Distributed sync locks with owner-token release
 *
 * All operations execute strictly single-threaded inside this actor — zero race conditions.
 */
export class CoordinatorDO extends DurableObject<Env> {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS rate_limits (
          member TEXT PRIMARY KEY,
          bucket_key TEXT NOT NULL,
          ts_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rate_limits_bucket_ts ON rate_limits(bucket_key, ts_ms);

        CREATE TABLE IF NOT EXISTS ai_rpm (
          member TEXT PRIMARY KEY,
          ts_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_rpm_ts ON ai_rpm(ts_ms);

        CREATE TABLE IF NOT EXISTS ai_inflight (
          lease_id TEXT PRIMARY KEY,
          category TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_ai_inflight_exp ON ai_inflight(expires_at_ms);

        CREATE TABLE IF NOT EXISTS ai_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS provider_quota (
          provider_date TEXT PRIMARY KEY,
          used_count INTEGER NOT NULL DEFAULT 0,
          reported_hits INTEGER,
          reported_limit INTEGER,
          expires_at_ms INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS locks (
          lock_key TEXT PRIMARY KEY,
          token TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL
        );
      `);
    });
  }

  private async ensureCleanupAlarm(): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (!existing) {
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_ALARM_INTERVAL_MS);
    }
  }

  private getState(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>(
      `SELECT value FROM ai_state WHERE key = ? LIMIT 1`,
      key
    ).toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setState(key: string, value: string): void {
    this.sql.exec(
      `INSERT INTO ai_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value
    );
  }

  private incCounter(key: string): number {
    const next = Number(this.getState(key) ?? '0') + 1;
    this.setState(key, String(next));
    return next;
  }

  // ------------------------------------------------------------
  // 1. Sliding-window rate limiting
  // ------------------------------------------------------------
  async checkRateLimit(
    namespace: string,
    subject: string,
    maxRequests: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const bucketKey = `${namespace}:${subject}`;
    const minTs = now - windowMs;

    this.sql.exec(`DELETE FROM rate_limits WHERE bucket_key = ? AND ts_ms <= ?`, bucketKey, minTs);

    const rows = this.sql.exec<{ cnt: number; oldest: number | null }>(
      `SELECT COUNT(*) AS cnt, MIN(ts_ms) AS oldest FROM rate_limits WHERE bucket_key = ?`,
      bucketKey
    ).toArray();

    const count = Number(rows[0]?.cnt ?? 0);
    if (count >= maxRequests) {
      const oldest = Number(rows[0]?.oldest ?? now);
      return {
        allowed: false,
        retryAfterMs: Math.max(500, windowMs - (now - oldest)),
        count,
      };
    }

    const member = `${now}-${crypto.randomUUID()}`;
    this.sql.exec(
      `INSERT INTO rate_limits (member, bucket_key, ts_ms) VALUES (?, ?, ?)`,
      member,
      bucketKey,
      now
    );
    await this.ensureCleanupAlarm();
    return { allowed: true, retryAfterMs: 0, count: count + 1 };
  }

  // ------------------------------------------------------------
  // 2. Gemini AI budget, concurrency leases & cooldowns
  // ------------------------------------------------------------
  async acquireAiSlot(input: {
    category: AiRequestCategory;
    rpmBudget?: number;
    backgroundReserve?: number;
    maxConcurrency?: number;
  }): Promise<AcquireAiSlotResult> {
    const now = Date.now();
    const rpmBudget = Math.max(1, input.rpmBudget ?? (Number(this.env.GEMINI_RPM_BUDGET) || 12));
    const rawReserve = input.backgroundReserve ?? (Number(this.env.GEMINI_BACKGROUND_RPM_RESERVE) || 4);
    const reserve = Math.min(rawReserve, Math.max(0, rpmBudget - 1));
    const maxConcurrency = Math.max(1, input.maxConcurrency ?? (Number(this.env.GEMINI_MAX_CONCURRENCY) || 3));
    const isPriority = input.category === 'ask_ai' || input.category === 'ask_match';
    const maxForCategory = isPriority ? rpmBudget : Math.max(1, rpmBudget - reserve);

    const cooldownUntil = Number(this.getState('generationCooldownUntil') ?? '0');
    if (cooldownUntil > now) {
      this.incCounter('skippedByBudget');
      return {
        allowed: false,
        reason: 'cooldown',
        retryAfterSeconds: Math.max(1, Math.ceil((cooldownUntil - now) / 1000)),
        rpmUsed: 0,
        inFlight: 0,
      };
    }

    // Prune expired concurrency leases & old sliding-window entries
    this.sql.exec(`DELETE FROM ai_inflight WHERE expires_at_ms <= ?`, now);
    this.sql.exec(`DELETE FROM ai_rpm WHERE ts_ms <= ?`, now - AI_WINDOW_MS);

    const inFlight = Number(
      this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ai_inflight`).one().cnt
    );
    if (inFlight >= maxConcurrency) {
      this.incCounter('skippedByBudget');
      return {
        allowed: false,
        reason: 'concurrency_limit',
        retryAfterSeconds: 2,
        rpmUsed: 0,
        inFlight,
      };
    }

    const rpmUsed = Number(
      this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ai_rpm`).one().cnt
    );
    if (rpmUsed >= maxForCategory) {
      this.incCounter('skippedByBudget');
      return {
        allowed: false,
        reason: !isPriority && rpmUsed < rpmBudget ? 'reserved_for_priority' : 'budget_exhausted',
        retryAfterSeconds: 10,
        rpmUsed,
        inFlight,
      };
    }

    const leaseId = `${now}-${input.category}-${crypto.randomUUID()}`;
    this.sql.exec(`INSERT INTO ai_rpm (member, ts_ms) VALUES (?, ?)`, leaseId, now);
    this.sql.exec(
      `INSERT INTO ai_inflight (lease_id, category, expires_at_ms) VALUES (?, ?, ?)`,
      leaseId,
      input.category,
      now + AI_LEASE_TTL_MS
    );
    this.incCounter(`req:${input.category}`);
    await this.ensureCleanupAlarm();

    return {
      allowed: true,
      leaseId,
      reason: 'ok',
      retryAfterSeconds: 0,
      rpmUsed: rpmUsed + 1,
      inFlight: inFlight + 1,
    };
  }

  async releaseAiSlot(leaseId: string): Promise<void> {
    if (!leaseId) return;
    this.sql.exec(`DELETE FROM ai_inflight WHERE lease_id = ?`, leaseId);
  }

  async recordAiOutcome(input: {
    category: AiRequestCategory;
    ok: boolean;
    isRateLimit?: boolean;
    errorKind?: string;
    retryAfterSeconds?: number;
    searchGrounded?: boolean;
    searchGroundingQuotaHit?: boolean;
    searchGroundingError?: string;
  }): Promise<void> {
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    if (input.searchGroundingQuotaHit) {
      this.incCounter('total429');
      this.setState('searchGroundingStatus', 'quota_exhausted');
      this.setState('searchGroundingLastError', (input.searchGroundingError ?? '').slice(0, 180));
      const cooldownMs = Math.max(60_000, clampCooldownMs(input.retryAfterSeconds ?? 120));
      this.setState('searchGroundingCooldownUntil', String(now + cooldownMs));
      return;
    }

    if (input.ok) {
      this.setState('lastSuccessAt', nowIso);
      if (input.category === 'ask_ai' || input.category === 'ask_match' || input.category === 'commentary') {
        this.setState('generationCooldownUntil', '0');
      }
      if (input.searchGrounded) {
        this.setState('searchGroundingStatus', 'available');
        this.setState('searchGroundingLastError', '');
        this.setState('searchGroundingCooldownUntil', '0');
      }
      return;
    }

    this.setState('lastErrorAt', nowIso);
    this.setState('lastErrorKind', input.errorKind ?? 'error');
    this.incCounter('totalErrors');
    if (input.isRateLimit) {
      this.incCounter('total429');
      this.setState('generationCooldownUntil', String(now + clampCooldownMs(input.retryAfterSeconds)));
    }
  }

  async getAiTelemetry() {
    const now = Date.now();
    this.sql.exec(`DELETE FROM ai_inflight WHERE expires_at_ms <= ?`, now);
    this.sql.exec(`DELETE FROM ai_rpm WHERE ts_ms <= ?`, now - AI_WINDOW_MS);

    const rpmUsed = Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ai_rpm`).one().cnt);
    const inFlight = Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ai_inflight`).one().cnt);
    const rpmBudget = Number(this.env.GEMINI_RPM_BUDGET) || 12;
    const reserve = Math.min(Number(this.env.GEMINI_BACKGROUND_RPM_RESERVE) || 4, Math.max(0, rpmBudget - 1));
    const genCooldownUntil = Number(this.getState('generationCooldownUntil') ?? '0');
    const searchCooldownUntil = Number(this.getState('searchGroundingCooldownUntil') ?? '0');
    const searchEnabled = this.env.GEMINI_SEARCH_GROUNDING_ENABLED !== 'false';
    const rawSearchStatus = (this.getState('searchGroundingStatus') ?? 'unknown') as SearchGroundingStatus;

    return {
      generationCooldownSeconds: genCooldownUntil > now ? Math.max(1, Math.ceil((genCooldownUntil - now) / 1000)) : 0,
      searchGroundingEnabled: searchEnabled,
      searchGroundingStatus: !searchEnabled ? 'disabled' : searchCooldownUntil > now ? 'quota_exhausted' : rawSearchStatus,
      searchGroundingCooldownSeconds: searchCooldownUntil > now ? Math.max(1, Math.ceil((searchCooldownUntil - now) / 1000)) : 0,
      searchGroundingLastError: this.getState('searchGroundingLastError') || null,
      lastSuccessAt: this.getState('lastSuccessAt') || null,
      lastErrorAt: this.getState('lastErrorAt') || null,
      lastErrorKind: this.getState('lastErrorKind') || null,
      total429: Number(this.getState('total429') ?? '0'),
      totalErrors: Number(this.getState('totalErrors') ?? '0'),
      skippedByBudget: Number(this.getState('skippedByBudget') ?? '0'),
      requests: {
        ask_ai: Number(this.getState('req:ask_ai') ?? '0'),
        ask_match: Number(this.getState('req:ask_match') ?? '0'),
        commentary: Number(this.getState('req:commentary') ?? '0'),
        moderation: Number(this.getState('req:moderation') ?? '0'),
        background: Number(this.getState('req:background') ?? '0'),
      },
      concurrency: { inFlight, max: Number(this.env.GEMINI_MAX_CONCURRENCY) || 3 },
      budget: {
        rpmUsed,
        rpmBudget,
        rpmRemaining: Math.max(0, rpmBudget - rpmUsed),
        backgroundReserve: reserve,
        backingStore: 'durable-object',
      },
    };
  }

  // ------------------------------------------------------------
  // 3. Atomic CricketData daily quota tracking
  // ------------------------------------------------------------
  async reserveProviderHit(provider = 'cricketdata', overrideHardLimit?: number): Promise<QuotaReserveResult> {
    const hardLimit = overrideHardLimit ?? (Number(this.env.CRICKETDATA_DAILY_HARD_LIMIT) || 80);
    const now = Date.now();
    const dateUtc = todayUtc();
    const key = `${provider.toLowerCase()}:${dateUtc}`;
    const exp = nextUtcMidnightMs(now);

    const rows = this.sql.exec<{ used_count: number; reported_hits: number | null }>(
      `SELECT used_count, reported_hits FROM provider_quota WHERE provider_date = ? LIMIT 1`,
      key
    ).toArray();

    const current = Math.max(Number(rows[0]?.used_count ?? 0), Number(rows[0]?.reported_hits ?? 0));
    if (current >= hardLimit) {
      return {
        allowed: false,
        usedToday: current,
        hardLimit,
        remaining: 0,
        reason: `Daily quota hard limit reached (${current}/${hardLimit}).`,
      };
    }

    const updated = current + 1;
    this.sql.exec(
      `INSERT INTO provider_quota (provider_date, used_count, expires_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(provider_date) DO UPDATE SET used_count = excluded.used_count, expires_at_ms = excluded.expires_at_ms`,
      key,
      updated,
      exp
    );
    await this.ensureCleanupAlarm();

    return {
      allowed: true,
      usedToday: updated,
      hardLimit,
      remaining: Math.max(0, hardLimit - updated),
    };
  }

  async reconcileProviderQuota(provider: string, hitsToday?: number, hitsLimit?: number): Promise<void> {
    const now = Date.now();
    const dateUtc = todayUtc();
    const key = `${provider.toLowerCase()}:${dateUtc}`;
    const exp = nextUtcMidnightMs(now);

    const rows = this.sql.exec<{ used_count: number; reported_hits: number | null; reported_limit: number | null }>(
      `SELECT used_count, reported_hits, reported_limit FROM provider_quota WHERE provider_date = ? LIMIT 1`,
      key
    ).toArray();

    const prevUsed = Number(rows[0]?.used_count ?? 0);
    const prevHits = Number(rows[0]?.reported_hits ?? 0);
    const prevLimit = rows[0]?.reported_limit ?? null;

    // Monotonic max: stale provider responses can never roll back usage.
    const reported =
      typeof hitsToday === 'number' && Number.isFinite(hitsToday) && hitsToday >= 0
        ? Math.max(prevHits, Math.floor(hitsToday))
        : prevHits;
    const nextUsed = Math.max(prevUsed, reported);
    const nextLimit =
      typeof hitsLimit === 'number' && Number.isFinite(hitsLimit) && hitsLimit > 0
        ? Math.floor(hitsLimit)
        : prevLimit;

    this.sql.exec(
      `INSERT INTO provider_quota (provider_date, used_count, reported_hits, reported_limit, expires_at_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider_date) DO UPDATE SET
         used_count = excluded.used_count,
         reported_hits = excluded.reported_hits,
         reported_limit = excluded.reported_limit,
         expires_at_ms = excluded.expires_at_ms`,
      key,
      nextUsed,
      reported || null,
      nextLimit,
      exp
    );
  }

  async getProviderQuotaStatus(provider = 'cricketdata', overrideHardLimit?: number) {
    const hardLimit = overrideHardLimit ?? (Number(this.env.CRICKETDATA_DAILY_HARD_LIMIT) || 80);
    const dateUtc = todayUtc();
    const key = `${provider.toLowerCase()}:${dateUtc}`;
    const rows = this.sql.exec<{ used_count: number; reported_hits: number | null; reported_limit: number | null }>(
      `SELECT used_count, reported_hits, reported_limit FROM provider_quota WHERE provider_date = ? LIMIT 1`,
      key
    ).toArray();

    const usedToday = Math.max(Number(rows[0]?.used_count ?? 0), Number(rows[0]?.reported_hits ?? 0));
    return {
      provider,
      dateUtc,
      usedToday,
      providerHitsToday: rows[0]?.reported_hits ?? null,
      providerHitsLimit: rows[0]?.reported_limit ?? null,
      hardLimit,
      remaining: Math.max(0, hardLimit - usedToday),
      blocked: usedToday >= hardLimit,
      backingStore: 'durable-object' as const,
    };
  }

  // ------------------------------------------------------------
  // 4. Atomic distributed locks with owner-token release
  // ------------------------------------------------------------
  async acquireLock(lockKey: string, ttlMs: number): Promise<LockResult> {
    const now = Date.now();
    this.sql.exec(`DELETE FROM locks WHERE expires_at_ms <= ?`, now);

    const existing = this.sql.exec<{ token: string; expires_at_ms: number }>(
      `SELECT token, expires_at_ms FROM locks WHERE lock_key = ? LIMIT 1`,
      lockKey
    ).toArray();

    if (existing.length > 0 && Number(existing[0].expires_at_ms) > now) {
      return { acquired: false };
    }

    const token = `${now}-${crypto.randomUUID()}`;
    this.sql.exec(
      `INSERT INTO locks (lock_key, token, expires_at_ms)
       VALUES (?, ?, ?)
       ON CONFLICT(lock_key) DO UPDATE SET token = excluded.token, expires_at_ms = excluded.expires_at_ms`,
      lockKey,
      token,
      now + Math.max(1_000, ttlMs)
    );
    await this.ensureCleanupAlarm();
    return { acquired: true, token };
  }

  async releaseLock(lockKey: string, token: string): Promise<boolean> {
    const existing = this.sql.exec<{ token: string }>(
      `SELECT token FROM locks WHERE lock_key = ? LIMIT 1`,
      lockKey
    ).toArray();
    if (existing.length === 0 || existing[0].token !== token) {
      return false;
    }
    this.sql.exec(`DELETE FROM locks WHERE lock_key = ? AND token = ?`, lockKey, token);
    return true;
  }

  // ------------------------------------------------------------
  // Periodic expiration & cleanup via DO Alarm
  // ------------------------------------------------------------
  async alarm(): Promise<void> {
    const now = Date.now();
    this.sql.exec(`DELETE FROM rate_limits WHERE ts_ms <= ?`, now - 5 * 60_000);
    this.sql.exec(`DELETE FROM ai_rpm WHERE ts_ms <= ?`, now - AI_WINDOW_MS);
    this.sql.exec(`DELETE FROM ai_inflight WHERE expires_at_ms <= ?`, now);
    this.sql.exec(`DELETE FROM locks WHERE expires_at_ms <= ?`, now);
    this.sql.exec(`DELETE FROM provider_quota WHERE expires_at_ms <= ?`, now);

    // Re-arm only if rows still exist (avoids waking idle Durable Objects unnecessarily)
    const remaining =
      Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM rate_limits`).one().cnt) +
      Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ai_inflight`).one().cnt) +
      Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM locks`).one().cnt) +
      Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM provider_quota`).one().cnt);

    if (remaining > 0) {
      await this.ctx.storage.setAlarm(now + CLEANUP_ALARM_INTERVAL_MS);
    }
  }

  /** Internal HTTP interface for Miniflare / Worker compatibility tests & RPC fallback. */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/rate-limit' && request.method === 'POST') {
        const b = (await request.json()) as {
          namespace: string;
          subject: string;
          maxRequests: number;
          windowMs: number;
        };
        return Response.json(await this.checkRateLimit(b.namespace, b.subject, b.maxRequests, b.windowMs));
      }
      if (url.pathname === '/ai/acquire' && request.method === 'POST') {
        const b = (await request.json()) as Parameters<CoordinatorDO['acquireAiSlot']>[0];
        return Response.json(await this.acquireAiSlot(b));
      }
      if (url.pathname === '/ai/release' && request.method === 'POST') {
        const b = (await request.json()) as { leaseId: string };
        await this.releaseAiSlot(b.leaseId);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/ai/outcome' && request.method === 'POST') {
        const b = (await request.json()) as Parameters<CoordinatorDO['recordAiOutcome']>[0];
        await this.recordAiOutcome(b);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/ai/telemetry' && request.method === 'GET') {
        return Response.json(await this.getAiTelemetry());
      }
      if (url.pathname === '/quota/reserve' && request.method === 'POST') {
        const b = (await request.json()) as { provider?: string; hardLimit?: number };
        return Response.json(await this.reserveProviderHit(b.provider, b.hardLimit));
      }
      if (url.pathname === '/quota/reconcile' && request.method === 'POST') {
        const b = (await request.json()) as { provider: string; hitsToday?: number; hitsLimit?: number };
        await this.reconcileProviderQuota(b.provider, b.hitsToday, b.hitsLimit);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/quota/status' && request.method === 'GET') {
        const provider = url.searchParams.get('provider') ?? 'cricketdata';
        return Response.json(await this.getProviderQuotaStatus(provider));
      }
      if (url.pathname === '/lock/acquire' && request.method === 'POST') {
        const b = (await request.json()) as { lockKey: string; ttlMs: number };
        return Response.json(await this.acquireLock(b.lockKey, b.ttlMs));
      }
      if (url.pathname === '/lock/release' && request.method === 'POST') {
        const b = (await request.json()) as { lockKey: string; token: string };
        return Response.json({ released: await this.releaseLock(b.lockKey, b.token) });
      }
      return Response.json({ error: 'Not found' }, { status: 404 });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : 'Coordinator error' },
        { status: 500 }
      );
    }
  }
}
