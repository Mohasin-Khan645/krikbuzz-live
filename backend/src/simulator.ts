import dns from 'node:dns';
import net from 'node:net';
import { env } from './config/env.js';

// Prevent Node.js 22 Happy Eyeballs dual-stack timeouts (ETIMEDOUT / ENETUNREACH) inside Docker.
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}
import { prisma } from './lib/prisma.js';
import { eventBus } from './lib/pubsub.js';
import { logger } from './lib/logger.js';
import { simulateNextBall } from './services/simulatorCore.js';
import { startProviderSyncScheduler } from './services/syncScheduler.js';

/**
 * Dedicated Live Match Simulator Worker Process.
 * Runs independently from API server instances so scaling the API horizontally
 * NEVER duplicates delivery timers.
 */
async function startSimulator() {
  if (!env.SIMULATOR_ENABLED) {
    logger.info('Simulator worker disabled via SIMULATOR_ENABLED=false');
    return;
  }

  await prisma.$connect();
  await eventBus.initPublisher();

  const matchId = env.DEMO_MATCH_ID || 'demo';
  const intervalMs = env.SIMULATOR_INTERVAL_MS || 3000;
  let running = true;
  let ticking = false;

  logger.info('Starting Krikbuzz Live simulator worker', {
    matchId,
    intervalMs,
    eventBusMode: eventBus.getMode(),
  });

  const tick = async () => {
    if (!running || ticking) return;
    ticking = true;
    try {
      const outcome = await simulateNextBall(matchId);
      if (!outcome.skipped) {
        logger.info('Ball simulated and committed', {
          matchId,
          seq: outcome.ball.seq,
          over: outcome.ball.overLabel,
          score: `${outcome.ball.scoreAfter}/${outcome.ball.wicketsAfter}`,
          event: outcome.ball.isWicket ? 'WICKET' : outcome.ball.chipLabel,
        });
      }
    } catch (err) {
      logger.error('Simulator tick failed', {
        matchId,
        err: err instanceof Error ? err.message : String(err),
      });
      await prisma.matchEvent
        .create({
          data: {
            matchId,
            type: 'simulator_error',
            severity: 'error',
            message: err instanceof Error ? err.message : String(err),
          },
        })
        .catch(() => {});
    } finally {
      ticking = false;
    }
  };

  // Trigger an immediate ball so a fresh demo always shows action quickly.
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  const syncScheduler = startProviderSyncScheduler();

  const shutdown = async (signal: string) => {
    logger.info(`Simulator received ${signal}, stopping...`);
    running = false;
    clearInterval(timer);
    syncScheduler.stop();
    await eventBus.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

startSimulator().catch((err) => {
  logger.error('Fatal simulator startup error', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
