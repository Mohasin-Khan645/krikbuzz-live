import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { getCricketDataProvider } from '../providers/index.js';
import { syncDiscoveryMatches } from './syncService.js';

export interface SyncSchedulerHandle {
  stop: () => void;
}

/**
 * Starts the periodic, quota-guarded provider discovery sync inside the
 * single dedicated worker process (`simulator.ts`) so horizontally scaled
 * API instances never duplicate external API hits.
 */
export function startProviderSyncScheduler(): SyncSchedulerHandle {
  if (!env.CRICKET_SYNC_ENABLED) {
    logger.info('Automatic CricketData sync scheduler disabled (CRICKET_SYNC_ENABLED=false)');
    return { stop: () => {} };
  }

  const provider = getCricketDataProvider();
  if (!provider.isConfigured()) {
    logger.info('Automatic CricketData sync scheduler skipped (provider not configured)', {
      reason: provider.getStatus().reason,
    });
    return { stop: () => {} };
  }

  // Enforce a safe minimum interval (at least 15 min) so free-tier quota cannot be burned.
  const intervalMs = Math.max(900_000, env.CRICKET_SYNC_INTERVAL_MS);
  let stopped = false;
  let running = false;

  const runOnce = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await syncDiscoveryMatches(provider);
      logger.info('Scheduled CricketData discovery sync finished', {
        status: result.status,
        processed: result.processed,
        liveFetched: result.liveFetched,
        fixturesFetched: result.fixturesFetched,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    } catch (err) {
      logger.error('Scheduled CricketData discovery sync failed', {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      running = false;
    }
  };

  logger.info('Starting scheduled CricketData discovery sync worker', {
    provider: provider.name,
    intervalMs,
  });

  // Trigger an initial sync shortly after startup (without blocking simulator boot).
  const initialTimer = setTimeout(() => void runOnce(), 5_000);
  const intervalTimer = setInterval(() => void runOnce(), intervalMs);

  return {
    stop: () => {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
    },
  };
}
