import express from 'express';
import type { createApp as CreateApp } from './contracts.ts';
import { errorMiddleware } from './errors.ts';
import { createRepository } from './repository/index.ts';
import { createRoutes } from './routes/index.ts';

export const createApp: typeof CreateApp = (db, options) => {
  const app = express();

  app.use(createRoutes(createRepository(db), options));
  app.use(errorMiddleware);

  return app;
};
