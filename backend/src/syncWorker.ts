import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { eventBus } from './lib/pubsub.js';
import { closeRedisCache } from './lib/cache.js';
import { logger } from './lib/logger.js';
import { getCricketDataProvider } from './providers/index.js';
import { syncCurrentMatchesOnly } from './services/syncService.js';

/**
 * Dedicated Background Cricket Data Synchronization Worker.
 * Runs independently from API server instances and uses Redis distributed locking
 * so scaling never duplicates external provider API calls.
 */
async function startSyncWorker() {
  const provider = getCricketDataProvider();
  if (!env.CRICKET_SYNC_ENABLED || !provider.isConfigured()) {
    logger.info('Sync worker idle: no authorized cricket data provider configured', {
      syncEnabled: env.CRICKET_SYNC_ENABLED,
      provider: provider.name,
    });
    return;
  }

  await prisma.$connect();
  await eventBus.initPublisher();

  let running = true;
  let ticking = false;

  const tick = async () => {
    if (!running || ticking) return;
    ticking = true;
    try {
      const res = await syncCurrentMatchesOnly(provider);
      logger.info('Sync cycle completed (currentMatches)', { provider: provider.name, ...res });
    } catch (err) {
      logger.error('Sync tick failed', { err: err instanceof Error ? err.message : String(err) });
    } finally {
      ticking = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), env.CRICKET_SYNC_INTERVAL_MS);

  const shutdown = async (signal: string) => {
    logger.info(`Sync worker received ${signal}, stopping...`);
    running = false;
    clearInterval(timer);
    await closeRedisCache();
    await eventBus.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

startSyncWorker().catch((err) => {
  logger.error('Fatal sync worker error', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
