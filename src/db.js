import { DatabaseSync } from 'node:sqlite';

export function openDatabase(path) {
  const db = new DatabaseSync(path);

  try {
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      BEGIN;

      CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
        balance INTEGER NOT NULL DEFAULT 0
          CHECK (balance BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER})
      ) STRICT;

      CREATE TABLE IF NOT EXISTS transfers (
        id INTEGER PRIMARY KEY,
        from_id INTEGER NOT NULL REFERENCES accounts(id),
        to_id INTEGER NOT NULL REFERENCES accounts(id),
        amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
        CHECK (from_id <> to_id)
      ) STRICT;

      COMMIT;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  return db;
}
