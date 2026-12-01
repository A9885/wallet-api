import express from 'express';
import type { createApp as CreateApp } from './contracts.ts';
import { errorMiddleware } from './errors.ts';
import { createRepository } from './repository/index.ts';
import { createRoutes } from './routes/index.ts';

export const createApp: typeof CreateApp = (db, options) => {
  const app = express();

  // Same routes at / (local, Vite proxy strips /api) and /api (Vercel keeps the original path).
  const routes = createRoutes(createRepository(db), options);
  // /api first: the router ends in a 404 catch-all that would swallow /api paths.
  app.use('/api', routes);
  app.use(routes);
  app.use(errorMiddleware);

  return app;
};
