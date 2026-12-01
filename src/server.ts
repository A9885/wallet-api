import { createApp } from './app.ts';
import { openDb } from './db.ts';

// Vercel: default-export the app, no listener. The filesystem there is ephemeral and
// per-instance, so this deployment is demo-only (data resets and can differ between instances).
// ponytail: SQLite in /tmp is the ceiling; a hosted DB is the upgrade path for real use.
const app = process.env.VERCEL ? createApp(openDb(process.env.WALLET_DB ?? '/tmp/wallet.db')) : undefined;
export default app;

if (!app) {
  const portInput = process.env.PORT ?? '3000';
  const port = Number(portInput);
  if (!/^[0-9]+$/.test(portInput) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }

  const db = openDb(process.env.WALLET_DB);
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
    if (db.open) db.close();
  });
}
