import { Hono } from 'hono';
import type { AppEnv } from '../types/hono.js';
import { getCricketDataProvider } from '../providers/index.js';

export const healthRouter = new Hono<AppEnv>();

let bootTimeMs: number | null = null;
function getUptimeSeconds(): number {
  const now = Date.now();
  if (bootTimeMs === null) bootTimeMs = now;
  return Math.max(0, Math.floor((now - bootTimeMs) / 1000));
}

healthRouter.get('/health', (c) => c.json({ status: 'ok' }));

healthRouter.get('/health/ready', async (c) => {
  try {
    await c.env.DB.prepare('SELECT 1').first();
    const provider = getCricketDataProvider(c.env).getStatus();
    return c.json({
      status: 'ok',
      db: 'connected',
      redis: 'durable-object',
      eventBusMode: 'durable-object',
      aiConfigured: Boolean(c.env.GEMINI_API_KEY?.trim()),
      provider,
      uptimeSeconds: getUptimeSeconds(),
    });
  } catch {
    return c.json(
      {
        status: 'degraded',
        db: 'disconnected',
        error: 'Readiness check failed',
      },
      503
    );
  }
});
