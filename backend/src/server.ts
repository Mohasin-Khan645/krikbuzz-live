import dns from 'node:dns';
import net from 'node:net';
import http from 'http';
import { createApp } from './app.js';

// Prevent Node.js 22 Happy Eyeballs dual-stack timeouts (ETIMEDOUT / ENETUNREACH) inside Docker.
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}
import { env } from './config/env.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { eventBus } from './lib/pubsub.js';
import { wsHub } from './services/wsHub.js';
import { logGeminiStartupStatus } from './services/aiService.js';
import { startProviderSyncScheduler, type SyncSchedulerHandle } from './services/syncScheduler.js';

async function bootstrap() {
  if (env.NODE_ENV === 'production') {
    if (env.JWT_SECRET.startsWith('dev-only-') || env.JWT_SECRET.length < 24) {
      throw new Error('Production environment requires a strong JWT_SECRET (min 24 characters)');
    }
    const usingPlaceholderJwt = env.JWT_SECRET === 'change-this-strong-production-secret-2026';
    const usingPlaceholderAdmin = env.ADMIN_PASSWORD === 'ChangeMeAdmin!2026';
    const usingWildcardCors = env.CORS_ORIGIN.split(',').map((o) => o.trim()).includes('*');
    if (env.REQUIRE_PRODUCTION_SECRETS) {
      if (usingPlaceholderJwt) {
        throw new Error('REQUIRE_PRODUCTION_SECRETS=true: placeholder JWT_SECRET is forbidden.');
      }
      if (usingPlaceholderAdmin) {
        throw new Error('REQUIRE_PRODUCTION_SECRETS=true: placeholder ADMIN_PASSWORD is forbidden.');
      }
      if (usingWildcardCors) {
        throw new Error('REQUIRE_PRODUCTION_SECRETS=true: wildcard CORS_ORIGIN is forbidden.');
      }
    } else {
      if (usingPlaceholderJwt) {
        logger.error('SECURITY WARNING: JWT_SECRET is using the publicly committed Compose placeholder. Override JWT_SECRET in your environment before public deployment.');
      }
      if (usingPlaceholderAdmin) {
        logger.error('SECURITY WARNING: ADMIN_PASSWORD is using the publicly committed Compose placeholder. Override ADMIN_PASSWORD before public deployment.');
      }
    }
  }
  await prisma.$connect();
  await eventBus.initSubscriber();
  logGeminiStartupStatus();

  const app = createApp();
  const server = http.createServer(app);
  wsHub.attach(server);

  server.listen(env.PORT, '0.0.0.0', () => {
    logger.info('Krikbuzz Live API listening', {
      port: env.PORT,
      env: env.NODE_ENV,
      eventBusMode: eventBus.getMode(),
      aiConfigured: Boolean(env.GEMINI_API_KEY),
      embedSyncScheduler: env.EMBED_SYNC_SCHEDULER,
    });
  });

  const embeddedSync: SyncSchedulerHandle | null = env.EMBED_SYNC_SCHEDULER
    ? startProviderSyncScheduler()
    : null;

  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    embeddedSync?.stop();
    await wsHub.close();
    server.close();
    await eventBus.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error('Fatal server startup error', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
