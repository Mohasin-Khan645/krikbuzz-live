import type { Env } from '../types/env.js';
import type { AiRequestCategory } from '../types/realtime.js';
import type { AcquireAiSlotResult, LockResult, QuotaReserveResult, RateLimitResult } from '../durable-objects/CoordinatorDO.js';

function getCoordinatorStub(env: Env): DurableObjectStub {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName('global'));
}

async function coordJson<T>(env: Env, path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const stub = getCoordinatorStub(env);
  const res = await stub.fetch(`https://coordinator${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`CoordinatorDO ${path} failed (${res.status}): ${text.slice(0, 120)}`);
  }
  return (await res.json()) as T;
}

export async function checkRateLimit(
  env: Env,
  namespace: string,
  subject: string,
  maxRequests: number,
  windowMs: number
): Promise<RateLimitResult> {
  return coordJson<RateLimitResult>(env, '/rate-limit', 'POST', {
    namespace,
    subject,
    maxRequests,
    windowMs,
  });
}

export async function acquireAiSlot(
  env: Env,
  category: AiRequestCategory
): Promise<Omit<AcquireAiSlotResult, 'reason'> & { reason: NonNullable<AcquireAiSlotResult['reason']> | 'distributed_budget_unavailable' }> {
  try {
    const res = await coordJson<AcquireAiSlotResult>(env, '/ai/acquire', 'POST', { category });
    return { ...res, reason: res.reason ?? (res.allowed ? 'ok' : 'budget_exhausted') };
  } catch {
    // Fail-closed when distributed coordination is unavailable
    return {
      allowed: false,
      reason: 'distributed_budget_unavailable',
      retryAfterSeconds: 5,
      rpmUsed: 0,
      inFlight: 0,
    };
  }
}

export async function releaseAiSlot(env: Env, leaseId?: string): Promise<void> {
  if (!leaseId) return;
  await coordJson(env, '/ai/release', 'POST', { leaseId }).catch(() => {});
}

export async function recordAiOutcome(
  env: Env,
  input: {
    category: AiRequestCategory;
    ok: boolean;
    isRateLimit?: boolean;
    errorKind?: string;
    retryAfterSeconds?: number;
    searchGrounded?: boolean;
    searchGroundingQuotaHit?: boolean;
    searchGroundingError?: string;
  }
): Promise<void> {
  await coordJson(env, '/ai/outcome', 'POST', input).catch(() => {});
}

export interface AiTelemetrySnapshot {
  generationStatus: 'ready' | 'cooldown' | 'unavailable';
  generationCooldownSeconds: number;
  searchGroundingEnabled: boolean;
  searchGroundingStatus: string;
  searchGroundingCooldownSeconds: number;
  searchGroundingLastError: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastErrorKind: string | null;
  total429: number;
  totalErrors: number;
  skippedByBudget: number;
  requests: Record<string, number>;
  concurrency: { inFlight: number; max: number };
  budget: {
    rpmUsed: number;
    rpmBudget: number;
    rpmRemaining: number;
    backgroundReserve: number;
    backingStore: string;
  };
}

export async function getAiTelemetry(env: Env): Promise<AiTelemetrySnapshot> {
  const raw = await coordJson<Omit<AiTelemetrySnapshot, 'generationStatus'>>(env, '/ai/telemetry', 'GET');
  const configured = Boolean(env.GEMINI_ENABLED !== 'false' && env.GEMINI_API_KEY?.trim());
  const generationStatus = !configured
    ? 'unavailable'
    : raw.generationCooldownSeconds > 0
      ? 'cooldown'
      : 'ready';
  return { ...raw, generationStatus };
}

export async function reserveProviderHit(
  env: Env,
  provider = 'cricketdata',
  hardLimit?: number
): Promise<QuotaReserveResult> {
  try {
    return await coordJson<QuotaReserveResult>(env, '/quota/reserve', 'POST', { provider, hardLimit });
  } catch {
    return {
      allowed: false,
      usedToday: 0,
      hardLimit: hardLimit ?? (Number(env.CRICKETDATA_DAILY_HARD_LIMIT) || 80),
      remaining: 0,
      reason: 'CoordinatorDO quota service unavailable (fail-closed).',
    };
  }
}

export async function reconcileProviderQuota(
  env: Env,
  provider: string,
  hitsToday?: number,
  hitsLimit?: number
): Promise<void> {
  await coordJson(env, '/quota/reconcile', 'POST', { provider, hitsToday, hitsLimit }).catch(() => {});
}

export async function getProviderQuotaStatus(env: Env, provider = 'cricketdata') {
  return coordJson<{
    provider: string;
    dateUtc: string;
    usedToday: number;
    providerHitsToday: number | null;
    providerHitsLimit: number | null;
    hardLimit: number;
    remaining: number;
    blocked: boolean;
    backingStore: string;
  }>(env, `/quota/status?provider=${encodeURIComponent(provider)}`, 'GET');
}

export async function withCoordinatorLock<T>(
  env: Env,
  lockKey: string,
  ttlMs: number,
  fn: () => Promise<T>
): Promise<{ acquired: boolean; result?: T }> {
  const lock = await coordJson<LockResult>(env, '/lock/acquire', 'POST', { lockKey, ttlMs });
  if (!lock.acquired || !lock.token) {
    return { acquired: false };
  }
  try {
    const result = await fn();
    return { acquired: true, result };
  } finally {
    await coordJson(env, '/lock/release', 'POST', { lockKey, token: lock.token }).catch(() => {});
  }
}
