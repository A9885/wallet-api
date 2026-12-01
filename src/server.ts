import { createApp, createLazyApp } from './app.ts';
import { dbConfigFromEnv, openDatabase } from './db.ts';

// Vercel: default-export a lazy app, no listener. The remote schema is never initialised here
// (`npm run db:init` does that); an uninitialised or unsupported one is refused with a 503.
const app = process.env.VERCEL
  ? createLazyApp(() => openDatabase(dbConfigFromEnv(process.env)))
  : undefined;
export default app;

if (!app) {
  const portInput = process.env.PORT ?? '3000';
  const port = Number(portInput);
  if (!/^[0-9]+$/.test(portInput) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }

  const db = await openDatabase(dbConfigFromEnv(process.env), { initialize: true });
  const server = createApp(db).listen(port, '127.0.0.1', error => {
    if (error) {
      db.close();
      console.error(error.message);
      process.exitCode = 1;
      return;
    }

    const address = server.address();
    if (address !== null && typeof address !== 'string') {
      console.log(`Wallet API listening at http://127.0.0.1:${address.port}`);
    }
  });
  server.on('close', () => {
    db.close();
  });
}
