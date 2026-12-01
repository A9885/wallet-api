import { createServer } from 'node:http';
import { createClient } from '@libsql/client';
import { createApp } from '../../src/app.ts';
import { openDatabase } from '../../src/db.ts';

export type WriterMessage =
  | { type: 'ready'; origin: string }
  | { type: 'contention'; blocked: boolean };

const path = process.argv[2];
const send = process.send?.bind(process);
if (!path || !send) throw new Error('WAL test writer requires a database path and IPC');

// The parent has already initialised the file; this process opens its OWN client on it.
const url = `file:${path}`;
const db = await openDatabase({ url });
const app = createApp(db);
let firstTransfer = true;

/** Probes with a throwaway client (a busy failure poisons a pooled connection), so the app's client is untouched. */
async function writerIsBlocked() {
  const probe = createClient({ url, intMode: 'number', timeout: 0 });
  try {
    const transaction = await probe.transaction('write');
    await transaction.rollback();
    transaction.close();
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return true;
    throw error;
  } finally {
    probe.close();
  }
}

const server = createServer((request, response) => {
  if (firstTransfer && request.method === 'POST' && request.url === '/transfers') {
    firstTransfer = false;
    // Probe while the test holds the write lock, then let the request proceed.
    void writerIsBlocked().then(blocked => {
      send({ type: 'contention', blocked } satisfies WriterMessage);
      app(request, response);
    });
    return;
  }
  app(request, response);
});

server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('WAL test writer has no port');
  send({ type: 'ready', origin: `http://127.0.0.1:${address.port}` } satisfies WriterMessage);
});

process.once('disconnect', () => server.close(() => db.close()));
