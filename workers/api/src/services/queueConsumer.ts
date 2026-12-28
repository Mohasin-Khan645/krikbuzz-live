import type { Env } from '../types/env.js';
import { generateId, nowIso } from '../db/index.js';
import { generateAndSaveCommentary, type CommentaryJobPayload } from './deliveryService.js';
import { syncDiscoveryMatches } from './syncService.js';

export type BackgroundJobMessage =
  | CommentaryJobPayload
  | { type: 'provider_sync'; scope?: 'discovery' };

/**
 * Processes a Cloudflare Queue batch idempotently with explicit ack/retry semantics.
 * Messages exceeding configured `max_retries` route automatically to the Dead-Letter Queue (`krikbuzz-jobs-dlq`).
 */
export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  env: Env
): Promise<{ acked: number; retried: number; dlqLogged: number }> {
  let acked = 0;
  let retried = 0;
  let dlqLogged = 0;

  for (const msg of batch.messages) {
    const body = msg.body as BackgroundJobMessage | null;
    if (!body || typeof body !== 'object' || !('type' in body)) {
      msg.ack();
      acked += 1;
      continue;
    }

    // DLQ consumer branch
    if (batch.queue.endsWith('-dlq')) {
      await env.DB.prepare(
        `INSERT INTO provider_sync_logs (id, provider_name, sync_type, status, records_processed, duration_ms, error_message, created_at)
         VALUES (?, 'queue-dlq', ?, 'error', 0, 0, ?, ?)`
      )
        .bind(generateId(), body.type, `Dead-lettered job after max retries: ${JSON.stringify(body).slice(0, 300)}`, nowIso())
        .run()
        .catch(() => {});
      msg.ack();
      dlqLogged += 1;
      continue;
    }

    try {
      if (body.type === 'ai_commentary') {
        await generateAndSaveCommentary(env, body);
      } else if (body.type === 'provider_sync') {
        await syncDiscoveryMatches(env);
      }
      msg.ack();
      acked += 1;
    } catch {
      if (msg.attempts >= 3) {
        await env.DB.prepare(
          `INSERT INTO match_events (id, match_id, type, severity, message, created_at)
           VALUES (?, ?, 'queue_job_failed', 'error', ?, ?)`
        )
          .bind(
            generateId(),
            body.type === 'ai_commentary' ? body.matchId : env.DEMO_MATCH_ID || 'demo',
            `Background job ${body.type} exhausted retries.`,
            nowIso()
          )
          .run()
          .catch(() => {});
        msg.ack();
        dlqLogged += 1;
      } else {
        msg.retry();
        retried += 1;
      }
    }
  }

  return { acked, retried, dlqLogged };
}

/**
 * Cloudflare Cron Trigger entrypoint (`0 * * * *`).
 * Runs quota-friendly CricketData discovery sync (`currentMatches` + `matches`, guarded by CoordinatorDO lock).
 */
export async function handleScheduledCron(env: Env): Promise<{ status: string; processed?: number; reason?: string }> {
  if (env.CRICKET_SYNC_ENABLED !== 'true') {
    return { status: 'skipped', reason: 'CRICKET_SYNC_ENABLED is not true' };
  }
  return syncDiscoveryMatches(env);
}
