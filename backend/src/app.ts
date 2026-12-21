import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { apiRouter } from './routes/index.js';
import { githubWebhookRouter } from './webhooks/github.js';
import { apiLimiter } from './middleware/auth.js';
import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { errorHandler, logger } from './utils/index.js';
import { renderMetrics } from './services/metrics.js';
import { Sentry, sentryEnabled } from './instrument.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN.split(','), credentials: true }));
  if (env.NODE_ENV !== 'test') app.use(pinoHttp({ logger }));
  // Webhooks need the raw body for signature verification: mount before express.json().
  app.use('/webhooks', githubWebhookRouter());
  app.use(express.json({ limit: '1mb' }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  // Readiness: the database must be connected.
  app.get('/ready', (_req, res) => {
    const ok = mongoose.connection.readyState === 1;
    res.status(ok ? 200 : 503).json({ ok, mongo: mongoose.connection.readyState });
  });
  // Prometheus metrics; protected by METRICS_TOKEN when set.
  app.get('/metrics', async (req, res, next) => {
    const token = process.env.METRICS_TOKEN;
    if (token) {
      const given = Buffer.from(req.headers.authorization ?? '');
      const want = Buffer.from(`Bearer ${token}`);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return res.status(401).end();
    }
    try {
      res.type('text/plain; version=0.0.4').send(await renderMetrics());
    } catch (e) {
      next(e);
    }
  });
  app.use('/api', apiLimiter, apiRouter());
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  if (sentryEnabled) Sentry.setupExpressErrorHandler(app);
  app.use(errorHandler);
  return app;
}
