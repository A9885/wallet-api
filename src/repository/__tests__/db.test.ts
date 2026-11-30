import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { openDb } from '../../db.ts';

it('names the unsupported database and leaves its data intact', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-legacy-'));
  const path = join(directory, 'older wallet.db');

  try {
    const legacy = new Database(path);
    try {
      legacy.exec(`
        CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
        INSERT INTO accounts (balance) VALUES (100);
      `);
    } finally {
      legacy.close();
    }
    const before = readFileSync(path);

    expect(() => openDb(path)).toThrow(new Error(
      `${path} has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.`,
    ));
    expect(readFileSync(path)).toEqual(before);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
