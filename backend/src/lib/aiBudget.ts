import crypto from 'crypto';
import { env } from '../config/env.js';
import { getRedisClient, isRedisReady } from './cache.js';
import { logger } from './logger.js';

export type AiRequestCategory = 'ask_ai' | 'ask_match' | 'commentary' | 'moderation' | 'background';
export type SearchGroundingStatus = 'available' | 'quota_exhausted' | 'disabled' | 'unknown';
export type BudgetBackingStore = 'redis' | 'in-memory-degraded' | 'unavailable';

export const AI_PRIORITY: Record<AiRequestCategory, number> = {
  ask_ai: 1,
  ask_match: 2,
  commentary: 3,
  moderation: 4,
  background: 5,
};

const RPM_KEY = 'ai:budget:rpm:zset';
const INFLIGHT_KEY = 'ai:budget:inflight:zset';
const TELEMETRY_KEY = 'ai:telemetry:v1';
const WINDOW_MS = 60_000;
const LEASE_TTL_MS = 45_000; // auto-expire stuck concurrency leases if a process crashes
const MIN_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 120_000;
const DEFAULT_COOLDOWN_MS = 15_000;

/**
 * Atomic Redis Lua script enforcing:
 * 1) Active generation 429 cooldown
 * 2) Bounded distributed concurrency via expiring lease members
 * 3) Priority-aware RPM sliding window (background stops once reserve is reached)
 * Returns: [allowed(1|0), reason, retryAfterSec, rpmUsed, inFlight]
 */
const ACQUIRE_LUA = `
local rpmKey = KEYS[1]
local inflightKey = KEYS[2]
local telemetryKey = KEYS[3]
local now = tonumber(ARGV[1])
local windowStart = tonumber(ARGV[2])
local leaseExpiry = tonumber(ARGV[3])
local maxForCategory = tonumber(ARGV[4])
local rpmBudget = tonumber(ARGV[5])
local maxConcurrency = tonumber(ARGV[6])
local member = ARGV[7]
local isPriority = tonumber(ARGV[8])

local cooldownUntil = tonumber(redis.call('HGET', telemetryKey, 'generationCooldownUntil') or '0')
if cooldownUntil > now then
  local retrySec = math.max(1, math.ceil((cooldownUntil - now) / 1000))
  return {0, 'cooldown', retrySec, 0, 0}
end

redis.call('ZREMRANGEBYSCORE', inflightKey, 0, now)
local inflight = redis.call('ZCARD', inflightKey)
if inflight >= maxConcurrency then
  return {0, 'concurrency_limit', 2, 0, inflight}
end

redis.call('ZREMRANGEBYSCORE', rpmKey, 0, windowStart)
local rpmUsed = redis.call('ZCARD', rpmKey)
if rpmUsed >= maxForCategory then
  local reason = 'budget_exhausted'
  if isPriority == 0 and rpmUsed < rpmBudget then
    reason = 'reserved_for_priority'
  end
  return {0, reason, 10, rpmUsed, inflight}
end

redis.call('ZADD', rpmKey, now, member)
redis.call('PEXPIRE', rpmKey, 65000)
redis.call('ZADD', inflightKey, leaseExpiry, member)
redis.call('PEXPIRE', inflightKey, 90000)
return {1, 'ok', 0, rpmUsed + 1, inflight + 1}
`;

interface LocalAiState {
  rpmTimestamps: number[];
  inFlightLeases: Map<string, number>;
  generationCooldownUntil: number;
  searchGroundingCooldownUntil: number;
  searchGroundingStatus: SearchGroundingStatus;
  searchGroundingLastError: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: string | null;
  total429: number;
  totalErrors: number;
  requests: Record<AiRequestCategory, number>;
  skippedByBudget: number;
}

const state: LocalAiState = {
  rpmTimestamps: [],
  inFlightLeases: new Map(),
  generationCooldownUntil: 0,
  searchGroundingCooldownUntil: 0,
  searchGroundingStatus: 'unknown',
  searchGroundingLastError: null,
  lastSuccessAt: null,
  lastErrorAt: null,
  lastErrorKind: null,
  total429: 0,
  totalErrors: 0,
  requests: {
    ask_ai: 0,
    ask_match: 0,
    commentary: 0,
    moderation: 0,
    background: 0,
  },
  skippedByBudget: 0,
};

let forceRedisUnavailableForTest = false;
let fallbackOverrideForTest: boolean | undefined;

export function setRedisAvailabilityForTest(available: boolean | null, allowInMemoryFallback?: boolean): void {
  forceRedisUnavailableForTest = available === false;
  fallbackOverrideForTest = allowInMemoryFallback;
}

export function isInMemoryFallbackAllowed(): boolean {
  if (fallbackOverrideForTest !== undefined) return fallbackOverrideForTest;
  if (env.GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK !== undefined) {
    return env.GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK;
  }
  // Safe default: single-node dev/test may degrade to in-memory; production fails closed when Redis is configured.
  return env.NODE_ENV !== 'production' || !env.REDIS_URL;
}

export interface AcquireSlotResult {
  allowed: boolean;
  leaseId?: string;
  reason?:
    | 'cooldown'
    | 'budget_exhausted'
    | 'concurrency_limit'
    | 'reserved_for_priority'
    | 'distributed_budget_unavailable';
  retryAfterSeconds?: number;
  backingStore: BudgetBackingStore;
}

export interface AiTelemetrySnapshot {
  model: string;
  enabled: boolean;
  configured: boolean;
  generationStatus: 'ok' | 'cooldown' | 'unconfigured' | 'disabled' | 'budget_unavailable';
  generationCooldownSeconds: number;
  searchGroundingEnabled: boolean;
  searchGroundingStatus: SearchGroundingStatus;
  searchGroundingCooldownSeconds: number;
  searchGroundingLastError: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: string | null;
  total429: number;
  totalErrors: number;
  skippedByBudget: number;
  requests: Record<AiRequestCategory, number>;
  concurrency: {
    inFlight: number;
    max: number;
  };
  budget: {
    rpmUsed: number;
    rpmBudget: number;
    rpmRemaining: number;
    backgroundReserve: number;
    backingStore: BudgetBackingStore;
  };
}

function clampCooldownMs(retryAfterSeconds?: number): number {
  if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(retryAfterSeconds * 1000)));
  }
  return DEFAULT_COOLDOWN_MS;
}

export function extractRetryAfterSeconds(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const msg = err instanceof Error ? err.message : String(err);
  const matchDelay = msg.match(/retry(?:Delay| in)\s*[:"]?\s*(\d+(?:\.\d+)?)\s*s/i);
  if (matchDelay) return Math.ceil(Number(matchDelay[1]));
  const e = err as { headers?: { get?: (k: string) => string | null } };
  const hdr = e.headers?.get?.('retry-after');
  if (hdr && /^\d+$/.test(hdr.trim())) return Number(hdr.trim());
  return undefined;
}

function pruneLocalLeases(now: number): void {
  for (const [id, expiry] of state.inFlightLeases.entries()) {
    if (expiry <= now) state.inFlightLeases.delete(id);
  }
}

function getActiveRedis() {
  if (forceRedisUnavailableForTest) return null;
  const client = getRedisClient();
  return client && isRedisReady() ? client : null;
}

async function getCurrentBudgetCounts(): Promise<{
  rpmUsed: number;
  inFlight: number;
  backingStore: BudgetBackingStore;
}> {
  const now = Date.now();
  const minScore = now - WINDOW_MS;
  const redis = getActiveRedis();

  if (redis) {
    try {
      const tx = redis.multi();
      tx.zremrangebyscore(RPM_KEY, 0, minScore);
      tx.zcard(RPM_KEY);
      tx.zremrangebyscore(INFLIGHT_KEY, 0, now);
      tx.zcard(INFLIGHT_KEY);
      const res = await tx.exec();
      return {
        rpmUsed: Number(res?.[1]?.[1] ?? 0),
        inFlight: Number(res?.[3]?.[1] ?? 0),
        backingStore: 'redis',
      };
    } catch {
      // fall through to degradation check
    }
  }

  if (!isInMemoryFallbackAllowed()) {
    return { rpmUsed: 0, inFlight: 0, backingStore: 'unavailable' };
  }

  state.rpmTimestamps = state.rpmTimestamps.filter((t) => t > minScore);
  pruneLocalLeases(now);
  return {
    rpmUsed: state.rpmTimestamps.length,
    inFlight: state.inFlightLeases.size,
    backingStore: 'in-memory-degraded',
  };
}

async function syncTelemetryToRedis(): Promise<void> {
  const redis = getActiveRedis();
  if (!redis) return;
  try {
    await redis.hset(TELEMETRY_KEY, {
      generationCooldownUntil: String(state.generationCooldownUntil),
      searchGroundingCooldownUntil: String(state.searchGroundingCooldownUntil),
      searchGroundingStatus: state.searchGroundingStatus,
      searchGroundingLastError: state.searchGroundingLastError ?? '',
      lastSuccessAt: state.lastSuccessAt ?? '',
      lastErrorAt: state.lastErrorAt ?? '',
      lastErrorKind: state.lastErrorKind ?? '',
      total429: String(state.total429),
      totalErrors: String(state.totalErrors),
      skippedByBudget: String(state.skippedByBudget),
    });
    await redis.expire(TELEMETRY_KEY, 86_400);
  } catch {
    // non-fatal telemetry mirror
  }
}

export async function acquireAiSlot(category: AiRequestCategory): Promise<AcquireSlotResult> {
  const now = Date.now();
  const minScore = now - WINDOW_MS;
  const rpmBudget = env.GEMINI_RPM_BUDGET;
  const reserve = Math.min(env.GEMINI_BACKGROUND_RPM_RESERVE, Math.max(0, rpmBudget - 1));
  const isPriorityUserRequest = category === 'ask_ai' || category === 'ask_match';
  const maxForCategory = isPriorityUserRequest ? rpmBudget : Math.max(1, rpmBudget - reserve);
  const leaseId = `${now}-${category}-${crypto.randomBytes(6).toString('hex')}`;

  // 1. Authoritative shared Redis atomic acquisition
  const redis = getActiveRedis();
  if (redis) {
    try {
      const res = (await redis.eval(
        ACQUIRE_LUA,
        3,
        RPM_KEY,
        INFLIGHT_KEY,
        TELEMETRY_KEY,
        String(now),
        String(minScore),
        String(now + LEASE_TTL_MS),
        String(maxForCategory),
        String(rpmBudget),
        String(env.GEMINI_MAX_CONCURRENCY),
        leaseId,
        isPriorityUserRequest ? '1' : '0'
      )) as [number, string, number, number, number];

      const allowed = Number(res[0]) === 1;
      if (!allowed) {
        state.skippedByBudget += 1;
        return {
          allowed: false,
          reason: res[1] as AcquireSlotResult['reason'],
          retryAfterSeconds: Number(res[2]) || 10,
          backingStore: 'redis',
        };
      }

      state.requests[category] = (state.requests[category] ?? 0) + 1;
      return { allowed: true, leaseId, backingStore: 'redis' };
    } catch (err) {
      logger.warn('Redis AI budget Lua eval failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Redis unavailable: fail closed unless explicit in-memory degraded fallback is allowed.
  if (!isInMemoryFallbackAllowed()) {
    state.skippedByBudget += 1;
    logger.warn('Redis AI budget unavailable; failing closed (no distributed coordination)', { category });
    return {
      allowed: false,
      reason: 'distributed_budget_unavailable',
      retryAfterSeconds: 10,
      backingStore: 'unavailable',
    };
  }

  // Explicit single-node in-memory degraded fallback
  if (state.generationCooldownUntil > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((state.generationCooldownUntil - now) / 1000));
    state.skippedByBudget += 1;
    return { allowed: false, reason: 'cooldown', retryAfterSeconds, backingStore: 'in-memory-degraded' };
  }

  pruneLocalLeases(now);
  if (state.inFlightLeases.size >= env.GEMINI_MAX_CONCURRENCY) {
    state.skippedByBudget += 1;
    return {
      allowed: false,
      reason: 'concurrency_limit',
      retryAfterSeconds: 2,
      backingStore: 'in-memory-degraded',
    };
  }

  state.rpmTimestamps = state.rpmTimestamps.filter((t) => t > minScore);
  if (state.rpmTimestamps.length >= maxForCategory) {
    state.skippedByBudget += 1;
    return {
      allowed: false,
      reason: !isPriorityUserRequest && state.rpmTimestamps.length < rpmBudget ? 'reserved_for_priority' : 'budget_exhausted',
      retryAfterSeconds: 10,
      backingStore: 'in-memory-degraded',
    };
  }

  state.inFlightLeases.set(leaseId, now + LEASE_TTL_MS);
  state.rpmTimestamps.push(now);
  state.requests[category] = (state.requests[category] ?? 0) + 1;
  return { allowed: true, leaseId, backingStore: 'in-memory-degraded' };
}

export function releaseAiSlot(leaseId?: string): void {
  if (leaseId) {
    state.inFlightLeases.delete(leaseId);
    const redis = getActiveRedis();
    if (redis) {
      redis.zrem(INFLIGHT_KEY, leaseId).catch(() => {});
    }
    return;
  }
  const firstKey = state.inFlightLeases.keys().next().value;
  if (firstKey) state.inFlightLeases.delete(firstKey);
}

export function isSearchGroundingAvailable(): { available: boolean; cooldownSeconds: number } {
  if (!env.GEMINI_SEARCH_GROUNDING_ENABLED) {
    return { available: false, cooldownSeconds: 0 };
  }
  const now = Date.now();
  if (state.searchGroundingCooldownUntil > now) {
    return {
      available: false,
      cooldownSeconds: Math.max(1, Math.ceil((state.searchGroundingCooldownUntil - now) / 1000)),
    };
  }
  return { available: true, cooldownSeconds: 0 };
}

export function recordAiSuccess(category: AiRequestCategory, opts?: { searchGrounded?: boolean }): void {
  state.lastSuccessAt = new Date().toISOString();
  if (category === 'ask_ai' || category === 'ask_match' || category === 'commentary') {
    state.generationCooldownUntil = 0;
  }
  if (opts?.searchGrounded) {
    state.searchGroundingStatus = 'available';
    state.searchGroundingLastError = null;
    state.searchGroundingCooldownUntil = 0;
  }
  void syncTelemetryToRedis();
}

export function recordAiFailure(
  category: AiRequestCategory,
  opts: { isRateLimit: boolean; errorKind: string; retryAfterSeconds?: number }
): void {
  state.lastErrorAt = new Date().toISOString();
  state.lastErrorKind = opts.errorKind;
  state.totalErrors += 1;

  if (opts.isRateLimit) {
    state.total429 += 1;
    const cooldownMs = clampCooldownMs(opts.retryAfterSeconds);
    state.generationCooldownUntil = Date.now() + cooldownMs;
    logger.warn('Gemini generation cooldown activated after 429', {
      category,
      cooldownSeconds: Math.round(cooldownMs / 1000),
    });
  }
  void syncTelemetryToRedis();
}

export function recordSearchGroundingQuotaHit(reason: string, retryAfterSeconds?: number): void {
  state.total429 += 1;
  state.searchGroundingStatus = 'quota_exhausted';
  state.searchGroundingLastError = reason.slice(0, 180);
  const cooldownMs = Math.max(60_000, clampCooldownMs(retryAfterSeconds ?? 120));
  state.searchGroundingCooldownUntil = Date.now() + cooldownMs;
  logger.warn('Gemini Search Grounding quota hit; normal generation remains active', {
    cooldownSeconds: Math.round(cooldownMs / 1000),
  });
  void syncTelemetryToRedis();
}

export function recordSearchGroundingSuccess(): void {
  state.searchGroundingStatus = 'available';
  state.searchGroundingLastError = null;
  state.searchGroundingCooldownUntil = 0;
  void syncTelemetryToRedis();
}

export async function getAiTelemetry(): Promise<AiTelemetrySnapshot> {
  const now = Date.now();
  const { rpmUsed, inFlight, backingStore } = await getCurrentBudgetCounts();
  const rpmBudget = env.GEMINI_RPM_BUDGET;
  const reserve = Math.min(env.GEMINI_BACKGROUND_RPM_RESERVE, Math.max(0, rpmBudget - 1));
  const configured = env.GEMINI_API_KEY.trim().length >= 12 && !/[\s\r\n]/.test(env.GEMINI_API_KEY.trim());

  const genCooldownSec =
    state.generationCooldownUntil > now
      ? Math.max(1, Math.ceil((state.generationCooldownUntil - now) / 1000))
      : 0;
  const searchCooldownSec =
    state.searchGroundingCooldownUntil > now
      ? Math.max(1, Math.ceil((state.searchGroundingCooldownUntil - now) / 1000))
      : 0;

  let generationStatus: AiTelemetrySnapshot['generationStatus'] = 'ok';
  if (!env.GEMINI_ENABLED) generationStatus = 'disabled';
  else if (!configured) generationStatus = 'unconfigured';
  else if (backingStore === 'unavailable') generationStatus = 'budget_unavailable';
  else if (genCooldownSec > 0) generationStatus = 'cooldown';

  const searchGroundingStatus: SearchGroundingStatus = !env.GEMINI_SEARCH_GROUNDING_ENABLED
    ? 'disabled'
    : state.searchGroundingCooldownUntil > now
      ? 'quota_exhausted'
      : state.searchGroundingStatus;

  return {
    model: env.GEMINI_MODEL,
    enabled: env.GEMINI_ENABLED,
    configured,
    generationStatus,
    generationCooldownSeconds: genCooldownSec,
    searchGroundingEnabled: env.GEMINI_SEARCH_GROUNDING_ENABLED,
    searchGroundingStatus,
    searchGroundingCooldownSeconds: searchCooldownSec,
    searchGroundingLastError: state.searchGroundingLastError,
    lastSuccessAt: state.lastSuccessAt,
    lastErrorAt: state.lastErrorAt,
    lastErrorKind: state.lastErrorKind,
    total429: state.total429,
    totalErrors: state.totalErrors,
    skippedByBudget: state.skippedByBudget,
    requests: { ...state.requests },
    concurrency: {
      inFlight,
      max: env.GEMINI_MAX_CONCURRENCY,
    },
    budget: {
      rpmUsed,
      rpmBudget,
      rpmRemaining: Math.max(0, rpmBudget - rpmUsed),
      backgroundReserve: reserve,
      backingStore,
    },
  };
}

export async function clearRedisAiBudgetForTest(): Promise<void> {
  resetAiBudgetForTest();
  const redis = getActiveRedis();
  if (redis) {
    try {
      await redis.del(RPM_KEY, INFLIGHT_KEY, TELEMETRY_KEY);
    } catch {
      // ignore
    }
  }
}

export function resetAiBudgetForTest(): void {
  state.rpmTimestamps = [];
  state.inFlightLeases.clear();
  state.generationCooldownUntil = 0;
  state.searchGroundingCooldownUntil = 0;
  state.searchGroundingStatus = 'unknown';
  state.searchGroundingLastError = null;
  state.lastSuccessAt = null;
  state.lastErrorAt = null;
  state.lastErrorKind = null;
  state.total429 = 0;
  state.totalErrors = 0;
  state.skippedByBudget = 0;
  state.requests = { ask_ai: 0, ask_match: 0, commentary: 0, moderation: 0, background: 0 };
}
