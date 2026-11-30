import { createServer } from 'node:http';
import { createApp } from '../../src/app.ts';
import { openDb } from '../../src/db.ts';

export type WriterMessage =
  | { type: 'ready'; origin: string }
  | { type: 'contention'; blocked: boolean };

const path = process.argv[2];
const send = process.send?.bind(process);
if (!path || !send) throw new Error('WAL test writer requires a database path and IPC');

const db = openDb(path);
const app = createApp(db);
let firstTransfer = true;

function writerIsBlocked() {
  const timeout = db.pragma('busy_timeout', { simple: true });
  db.pragma('busy_timeout = 0');
  try {
    db.transaction(() => {}).immediate();
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return true;
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${timeout}`);
  }
}

const server = createServer((request, response) => {
  if (firstTransfer && request.method === 'POST' && request.url === '/transfers') {
    firstTransfer = false;
    // Probe on the application's own connection while the test holds the write lock.
    send({ type: 'contention', blocked: writerIsBlocked() } satisfies WriterMessage);
  }
  app(request, response);
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('WAL test writer has no port');
  send({ type: 'ready', origin: `http://127.0.0.1:${address.port}` } satisfies WriterMessage);
});

process.once('disconnect', () => server.close(() => db.close()));
