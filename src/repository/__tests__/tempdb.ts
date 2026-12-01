import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { WalletDb } from '../../contracts.ts';
import { openDatabase } from '../../db.ts';

const directories: string[] = [];
const clients: WalletDb[] = [];

/** A fresh directory under os.tmpdir(), removed after each test. */
export function tempPath(file = 'wallet.db') {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-repo-'));
  directories.push(directory);
  return join(directory, file);
}

/** Opens (and initialises) a database in its own temp file; closed and deleted after the test. */
export async function tempDb(path = tempPath()) {
  const db = await openDatabase({ url: `file:${path}` }, { initialize: true });
  clients.push(db);
  return { db, path };
}

export function track(db: WalletDb) {
  clients.push(db);
  return db;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
