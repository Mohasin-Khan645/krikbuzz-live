import { env } from '../config/env.js';
import { getRedisClient } from './cache.js';

export interface ProviderQuotaStatus {
  provider: string;
  dateUtc: string;
  usedToday: number;
  providerHitsToday: number | null;
  providerHitsLimit: number | null;
  hardLimit: number;
  remaining: number;
  blocked: boolean;
  backingStore: 'redis' | 'memory' | 'redis-unavailable';
}

const memoryCounters = new Map<string, number>();
const lastProviderMeta = new Map<
  string,
  { hitsToday: number | null; hitsLimit: number | null; dateUtc: string }
>();

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function secondsUntilNextUtcMidnight(): number {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 5);
  return Math.max(60, Math.ceil((next - now.getTime()) / 1000));
}

function quotaKey(provider: string, dateUtc: string): string {
  return `quota:${provider.toLowerCase()}:${dateUtc}`;
}

function providerMetaKey(provider: string, dateUtc: string): string {
  return `quota:${provider.toLowerCase()}:${dateUtc}:meta`;
}

// Atomic check-and-increment in Redis so concurrent calls can NEVER exceed hardLimit.
const ATOMIC_RESERVE_LUA = `
  local key = KEYS[1]
  local limit = tonumber(ARGV[1])
  local ttl = tonumber(ARGV[2])
  local current = tonumber(redis.call('GET', key) or '0')
  if current >= limit then
    return {0, current}
  end
  local updated = redis.call('INCR', key)
  if updated == 1 then
    redis.call('EXPIRE', key, ttl)
  end
  return {1, updated}
`;

// Atomic monotonic max update so stale provider responses can never roll back quota.
const ATOMIC_RECONCILE_MAX_LUA = `
  local key = KEYS[1]
  local reported = tonumber(ARGV[1])
  local ttl = tonumber(ARGV[2])
  local current = tonumber(redis.call('GET', key) or '0')
  if reported > current then
    redis.call('SET', key, tostring(reported), 'EX', ttl)
    return reported
  end
  return current
`;

/**
 * Reserves ONE provider API hit atomically before making an outbound HTTP request.
 * - Uses Redis Lua script when Redis is connected (safe across concurrent requests & replicas).
 * - If REDIS_URL is configured but Redis is temporarily unreachable, fails SAFE (blocks automatic calls).
 * - Uses local in-memory counter only for single-node dev/test where REDIS_URL is empty.
 */
export async function reserveProviderHit(
  provider = 'cricketdata',
  overrideHardLimit?: number
): Promise<{ allowed: boolean; usedToday: number; hardLimit: number; reason?: string }> {
  const hardLimit = overrideHardLimit ?? env.CRICKETDATA_DAILY_HARD_LIMIT;
  const dateUtc = todayUtc();
  const key = quotaKey(provider, dateUtc);
  const redis = getRedisClient();

  if (redis) {
    try {
      const res = (await redis.eval(
        ATOMIC_RESERVE_LUA,
        1,
        key,
        String(hardLimit),
        String(secondsUntilNextUtcMidnight())
      )) as [number, number];
      const allowed = Number(res[0]) === 1;
      const usedToday = Number(res[1]);
      if (!allowed) {
        return {
          allowed: false,
          usedToday,
          hardLimit,
          reason: `Daily quota hard limit reached (${usedToday}/${hardLimit}).`,
        };
      }
      return { allowed: true, usedToday, hardLimit };
    } catch {
      return {
        allowed: false,
        usedToday: hardLimit,
        hardLimit,
        reason: 'Redis quota store error; blocking outbound provider call safely.',
      };
    }
  }

  if (env.REDIS_URL.trim()) {
    return {
      allowed: false,
      usedToday: 0,
      hardLimit,
      reason: 'Redis is configured but unavailable; blocking outbound provider call to protect quota.',
    };
  }

  const current = memoryCounters.get(key) ?? 0;
  if (current >= hardLimit) {
    return {
      allowed: false,
      usedToday: current,
      hardLimit,
      reason: `Daily quota hard limit reached (${current}/${hardLimit}).`,
    };
  }
  const updated = current + 1;
  memoryCounters.set(key, updated);
  return { allowed: true, usedToday: updated, hardLimit };
}

/**
 * Syncs local quota counter upward when CricketData reports a higher `info.hitsToday`.
 */
export async function reconcileProviderReportedQuota(
  provider: string,
  hitsToday?: number,
  hitsLimit?: number
): Promise<void> {
  if (typeof hitsToday !== 'number' && typeof hitsLimit !== 'number') return;
  const dateUtc = todayUtc();
  const key = quotaKey(provider, dateUtc);
  const metaKey = providerMetaKey(provider, dateUtc);
  const ttl = secondsUntilNextUtcMidnight();

  const pKey = provider.toLowerCase();
  const prev = lastProviderMeta.get(pKey);
  const nextHitsToday =
    typeof hitsToday === 'number' && Number.isFinite(hitsToday) && hitsToday >= 0
      ? Math.max(prev?.dateUtc === dateUtc ? (prev.hitsToday ?? 0) : 0, Math.floor(hitsToday))
      : prev?.dateUtc === dateUtc
        ? prev.hitsToday
        : null;
  const nextHitsLimit =
    typeof hitsLimit === 'number' && Number.isFinite(hitsLimit) && hitsLimit > 0
      ? Math.floor(hitsLimit)
      : prev?.dateUtc === dateUtc
        ? prev.hitsLimit
        : null;
  lastProviderMeta.set(pKey, { hitsToday: nextHitsToday, hitsLimit: nextHitsLimit, dateUtc });

  const redis = getRedisClient();
  if (redis) {
    try {
      if (typeof hitsToday === 'number' && Number.isFinite(hitsToday)) {
        await redis.eval(ATOMIC_RECONCILE_MAX_LUA, 1, key, String(Math.floor(hitsToday)), String(ttl));
      }
      await redis.set(
        metaKey,
        JSON.stringify({ hitsToday: nextHitsToday, hitsLimit: nextHitsLimit }),
        'EX',
        ttl
      );
    } catch {
      // non-fatal reconciliation
    }
    return;
  }

  if (!env.REDIS_URL.trim() && typeof hitsToday === 'number' && Number.isFinite(hitsToday)) {
    const current = memoryCounters.get(key) ?? 0;
    if (Math.floor(hitsToday) > current) {
      memoryCounters.set(key, Math.floor(hitsToday));
    }
  }
}

export async function getProviderQuotaStatus(
  provider = 'cricketdata',
  overrideHardLimit?: number
): Promise<ProviderQuotaStatus> {
  const hardLimit = overrideHardLimit ?? env.CRICKETDATA_DAILY_HARD_LIMIT;
  const dateUtc = todayUtc();
  const key = quotaKey(provider, dateUtc);
  const metaKey = providerMetaKey(provider, dateUtc);
  const redis = getRedisClient();

  let usedToday = 0;
  const cachedMeta = lastProviderMeta.get(provider.toLowerCase());
  let providerHitsToday = cachedMeta?.dateUtc === dateUtc ? cachedMeta.hitsToday : null;
  let providerHitsLimit = cachedMeta?.dateUtc === dateUtc ? cachedMeta.hitsLimit : null;
  let backingStore: ProviderQuotaStatus['backingStore'] = 'memory';

  if (redis) {
    backingStore = 'redis';
    try {
      usedToday = Number((await redis.get(key)) ?? '0');
      const rawMeta = await redis.get(metaKey);
      if (rawMeta) {
        const parsed = JSON.parse(rawMeta) as { hitsToday?: number | null; hitsLimit?: number | null };
        if (typeof parsed.hitsToday === 'number') providerHitsToday = parsed.hitsToday;
        if (typeof parsed.hitsLimit === 'number') providerHitsLimit = parsed.hitsLimit;
      }
    } catch {
      backingStore = 'redis-unavailable';
    }
  } else if (env.REDIS_URL.trim()) {
    backingStore = 'redis-unavailable';
  } else {
    usedToday = memoryCounters.get(key) ?? 0;
  }

  const effectiveUsed = Math.max(usedToday, providerHitsToday ?? 0);
  return {
    provider,
    dateUtc,
    usedToday: effectiveUsed,
    providerHitsToday,
    providerHitsLimit,
    hardLimit,
    remaining: Math.max(0, hardLimit - effectiveUsed),
    blocked: backingStore === 'redis-unavailable' || effectiveUsed >= hardLimit,
    backingStore,
  };
}

export function resetProviderQuotaForTest(): void {
  memoryCounters.clear();
  lastProviderMeta.clear();
}
