import { createApp } from './app.ts';
import { openDb } from './db.ts';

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
