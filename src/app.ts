import express from 'express';
import type { createApp as CreateApp, createLazyApp as CreateLazyApp, WalletDb } from './contracts.ts';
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

export const createLazyApp: typeof CreateLazyApp = (open, options) => {
  const app = express();
  let ready: Promise<express.Express> | undefined;

  app.use(async (request, response, next) => {
    // One shared open per instance; a rejected open is dropped so the next request retries.
    // Promise.resolve().then(open) turns a synchronous throw from open into a rejection too.
    const attempt = ready ??= Promise.resolve().then(open).then((db: WalletDb) => createApp(db, options));
    let inner: express.Express;
    try {
      inner = await attempt;
    } catch (error) {
      if (ready === attempt) ready = undefined;
      // Name and code only: messages could carry connection details.
      console.error('Database open failed:', (error as { name?: string })?.name, (error as { code?: string })?.code);
      response.status(503).json({ error: 'database_busy', message: 'Database is unavailable. Try again later.' });
      return;
    }
    inner(request, response, next);
  });

  return app;
};
