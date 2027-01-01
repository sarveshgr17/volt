import { Router } from 'express';
import { HealthResponseSchema } from '@volt/shared';
import type { AppEnv } from '../config/env.js';
import type { Database } from '../db/connection.js';
import { checkDatabaseReadHealth } from '../db/health.js';

export function createHealthRouter(db: Database, env: AppEnv): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    const status = await checkDatabaseReadHealth(db);
    const payload = HealthResponseSchema.parse({
      ok: status.ok,
      db: status.ok ? 'ok' : 'error',
      models: {
        primary: env.geminiModel,
        fallback: env.geminiFallbackModel,
      },
      timestamp: new Date().toISOString(),
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(status.ok ? 200 : 503).json(payload);
  });

  return router;
}
