import type { Env } from '../types/env.js';
import type { WsServerEvent } from '../types/realtime.js';

function getRoomStub(env: Env, matchId: string): DurableObjectStub {
  return env.MATCH_ROOM.get(env.MATCH_ROOM.idFromName(matchId));
}

async function roomJson<T>(env: Env, matchId: string, path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const stub = getRoomStub(env, matchId);
  const res = await stub.fetch(`https://room${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`MatchRoomDO ${path} failed (${res.status}): ${text.slice(0, 120)}`);
  }
  return (await res.json()) as T;
}

export interface AllocateSeqResponse {
  status: 'allocated' | 'pending' | 'duplicate';
  seq: number;
  idempotencyKey: string;
  committed: boolean;
  payload?: unknown;
}

export async function allocateMatchSeq(
  env: Env,
  matchId: string,
  idempotencyKey?: string,
  d1MaxSeq?: number
): Promise<AllocateSeqResponse> {
  return roomJson<AllocateSeqResponse>(env, matchId, '/internal/allocate', 'POST', {
    matchId,
    idempotencyKey,
    d1MaxSeq,
  });
}

export async function commitMatchBall(
  env: Env,
  matchId: string,
  seq: number,
  ballData: Record<string, unknown>,
  idempotencyKey?: string
): Promise<{ ok: boolean; seq: number; duplicate: boolean; deliveredCount: number }> {
  return roomJson(env, matchId, '/internal/commit', 'POST', {
    matchId,
    seq,
    idempotencyKey,
    ballData,
  });
}

export async function rollbackMatchSeq(
  env: Env,
  matchId: string,
  seq: number,
  idempotencyKey?: string
): Promise<void> {
  await roomJson(env, matchId, '/internal/rollback', 'POST', { seq, idempotencyKey }).catch(() => {});
}

export async function broadcastMatchEvent(env: Env, matchId: string, event: WsServerEvent): Promise<void> {
  await roomJson(env, matchId, '/internal/broadcast', 'POST', { event }).catch(() => {});
}

export async function reconcileMatchRoom(
  env: Env,
  matchId: string,
  forceStaleCleanup = false
): Promise<{ promoted: number[]; cleared: number[]; remainingPending: number }> {
  return roomJson(env, matchId, '/internal/reconcile', 'POST', { forceStaleCleanup });
}

export async function getMatchRoomState(env: Env, matchId: string) {
  return roomJson<{
    matchId: string | null;
    lastSeq: number;
    highWaterSeq: number;
    pendingCount: number;
    onlineCount: number;
    journalCount: number;
    minJournalSeq: number | null;
    maxJournalSeq: number | null;
  }>(env, matchId, '/internal/state', 'GET');
}
