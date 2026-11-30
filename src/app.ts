import express from 'express';
import type { createApp as CreateApp } from './contracts.ts';
import { errorMiddleware } from './errors.ts';
import { createRepository } from './repository/index.ts';
import { captureJsonBody, createRoutes } from './routes/index.ts';

export const createApp: typeof CreateApp = (db, options) => {
  const app = express();

  app.use(express.json({ limit: '10kb', verify: captureJsonBody }));
  app.use(createRoutes(createRepository(db), options));
  app.use(errorMiddleware);

  return app;
};
