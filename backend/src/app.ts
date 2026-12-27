import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.js';
import { matchesRouter } from './routes/matches.js';
import { predictionsRouter } from './routes/predictions.js';
import { chatRouter } from './routes/chat.js';
import { askRouter } from './routes/ask.js';
import { aiRouter } from './routes/ai.js';
import { adminRouter } from './routes/admin.js';
import { seriesRouter } from './routes/series.js';
import { errorHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

  const allowedOrigins = env.CORS_ORIGIN.split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  const allowWildcard = env.NODE_ENV !== 'production' && allowedOrigins.includes('*');

  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow same-origin / non-browser requests (curl, server tests, healthchecks)
        if (!origin || allowWildcard || allowedOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: !allowWildcard,
    })
  );

  app.use(express.json({ limit: '1mb' }));

  app.use('/api', healthRouter);
  app.use('/api', authRouter);
  app.use('/api', matchesRouter);
  app.use('/api', predictionsRouter);
  app.use('/api', chatRouter);
  app.use('/api', askRouter);
  app.use('/api', aiRouter);
  app.use('/api', seriesRouter);
  app.use('/api', adminRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: 'API route not found' });
  });

  app.use(errorHandler);

  return app;
}
