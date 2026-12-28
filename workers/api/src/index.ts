import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import { ZodError } from 'zod';
import type { Env } from './types/env.js';
import type { AppEnv } from './types/hono.js';
import { MatchRoomDO } from './durable-objects/MatchRoomDO.js';
import { CoordinatorDO } from './durable-objects/CoordinatorDO.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.js';
import { matchesRouter } from './routes/matches.js';
import { seriesRouter } from './routes/series.js';
import { predictionsRouter } from './routes/predictions.js';
import { chatRouter } from './routes/chat.js';
import { askRouter } from './routes/ask.js';
import { aiRouter } from './routes/ai.js';
import { adminRouter } from './routes/admin.js';
import { historyRouter } from './routes/history.js';
import { handleQueueBatch, handleScheduledCron } from './services/queueConsumer.js';
import { HttpError } from './utils/http.js';
import { isValidMatchId, validateWsOrigin, verifyOptionalWsAuth } from './utils/wsSecurity.js';

export { MatchRoomDO, CoordinatorDO };

const app = new Hono<AppEnv>();

// Security headers on REST endpoints (skip /ws so 101 WebSocket responses stay immutable in workerd)
app.use(
  '/api/*',
  secureHeaders({
    crossOriginResourcePolicy: 'cross-origin',
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
  })
);

// Dynamic CORS allowlist matching original Express app.ts behavior
app.use('/api/*', async (c, next) => {
  const allowed = (c.env.CORS_ORIGIN || '')
    .split(',')
    .map((o: string) => o.trim())
    .filter(Boolean);
  const allowWildcard = c.env.ENVIRONMENT === 'development' && allowed.includes('*');

  const mw = cors({
    origin: (origin) => {
      if (!origin) return origin;
      if (allowWildcard) return '*';
      if (allowed.includes(origin)) return origin;
      return null;
    },
    credentials: !allowWildcard,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  });
  return mw(c, next);
});

// Explicitly block any public probe of internal Durable Object endpoints
app.all('/internal/*', (c) => c.json({ error: 'Not found' }, 404));

// Mount all API routers (36 HTTP endpoints preserving exact /api/* contract)
app.route('/api', healthRouter);
app.route('/api', authRouter);
app.route('/api', matchesRouter);
app.route('/api', seriesRouter);
app.route('/api', predictionsRouter);
app.route('/api', chatRouter);
app.route('/api', askRouter);
app.route('/api', aiRouter);
app.route('/api', adminRouter);
app.route('/api', historyRouter);

// Consistent 404 for unknown API paths
app.all('/api/*', (c) => c.json({ error: 'API route not found' }, 404));

// WebSocket upgrade route -> deterministic MatchRoomDO
app.get('/ws', async (c) => {
  const request = c.req.raw;
  const url = new URL(request.url);
  const matchId = (url.searchParams.get('matchId') || c.env.DEMO_MATCH_ID || 'demo').trim();

  if (!isValidMatchId(matchId)) {
    return c.json({ error: 'Invalid matchId' }, 400);
  }

  const sinceParam = url.searchParams.get('since');
  if (sinceParam !== null && sinceParam !== '') {
    const parsed = Number(sinceParam);
    if (!Number.isInteger(parsed) || parsed < 0) {
      return c.json({ error: 'Invalid since sequence number' }, 400);
    }
  }

  const originCheck = validateWsOrigin(request, c.env);
  if (!originCheck.ok) {
    return c.json({ error: originCheck.error }, originCheck.status);
  }

  const authCheck = await verifyOptionalWsAuth(request, c.env);
  if (!authCheck.ok) {
    return c.json({ error: authCheck.error }, authCheck.status);
  }

  const matchExists = await c.env.DB.prepare(`SELECT id FROM matches WHERE id = ? LIMIT 1`)
    .bind(matchId)
    .first<{ id: string }>();
  if (!matchExists) {
    return c.json({ error: 'Match not found' }, 404);
  }

  // Strip any client-supplied internal verification headers before setting trusted values
  const headers = new Headers(request.headers);
  headers.delete('x-verified-match-id');
  headers.delete('x-verified-user-id');
  headers.delete('x-verified-role');
  headers.set('x-verified-match-id', matchId);
  if (authCheck.userId) headers.set('x-verified-user-id', authCheck.userId);
  if (authCheck.role) headers.set('x-verified-role', authCheck.role);

  const forwarded = new Request(request.url, { method: request.method, headers });
  const stub = c.env.MATCH_ROOM.get(c.env.MATCH_ROOM.idFromName(matchId));
  return stub.fetch(forwarded);
});

app.notFound((c) => c.json({ error: 'Not found' }, 404));

// Global error handler preserving exact Express errorHandler status codes & safety
app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json(
      { error: err.message, ...(err.code ? { code: err.code } : {}) },
      err.status as 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 502 | 503 | 504
    );
  }

  if (err instanceof ZodError) {
    return c.json(
      {
        error: 'Validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      400
    );
  }

  const msg = err instanceof Error ? err.message : String(err);
  if (/UNIQUE constraint failed/i.test(msg)) {
    return c.json({ error: 'A record with these unique fields already exists' }, 409);
  }

  // Never leak stack traces, SQL, or secrets to clients
  return c.json({ error: 'Internal server error' }, 500);
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(handleScheduledCron(env));
  },

  async queue(batch: MessageBatch<unknown>, env: Env) {
    await handleQueueBatch(batch, env);
  },
} satisfies ExportedHandler<Env>;
