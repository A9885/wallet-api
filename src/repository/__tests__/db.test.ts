import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function withDbPath(assertions: (path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-schema-'));
  try {
    assertions(join(directory, 'wallet.db'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('initializes a zero-byte database with the complete versioned schema', () => {
  withDbPath(path => {
    writeFileSync(path, '');
    const db = openDb(path);
    try {
      expect(db.pragma('user_version', { simple: true })).toBe(2);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
      ).pluck().all()).toEqual(['accounts', 'idempotency_keys', 'ledger_entries', 'transfers']);
    } finally {
      db.close();
    }
  });
});

it('reopens a valid database without changing its stored account', () => {
  withDbPath(path => {
    const db = openDb(path);
    try {
      db.prepare('INSERT INTO accounts (name, created_at, token_hash) VALUES (?, ?, ?)')
        .run('Alice', '2026-01-01T00:00:00.000Z', 'a'.repeat(64));
    } finally {
      db.close();
    }

    const reopened = openDb(path);
    try {
      expect(reopened.prepare('SELECT name, balance_paise FROM accounts').all())
        .toEqual([{ name: 'Alice', balance_paise: 0 }]);
    } finally {
      reopened.close();
    }
  });
});

it.each([
  ['missing table', 'DROP TABLE ledger_entries'],
  ['altered table', 'ALTER TABLE accounts ADD COLUMN nickname TEXT'],
  ['unexpected version', 'PRAGMA user_version = 3'],
])('rejects a database with %s without changing it', (_description, change) => {
  withDbPath(path => {
    const db = openDb(path);
    try {
      db.exec(change);
    } finally {
      db.close();
    }
    const before = readFileSync(path);

    expect(() => openDb(path)).toThrow(`${path} has an unsupported schema`);
    expect(readFileSync(path)).toEqual(before);
  });
});

it('rejects versioned tables with a missing balance CHECK constraint', () => {
  withDbPath(path => {
    const reference = openDb(':memory:');
    let definitions: string[];
    try {
      definitions = reference.prepare<[], string>(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' ORDER BY rowid",
      ).pluck().all();
    } finally {
      reference.close();
    }
    const schema = definitions.join(';\n');
    const incomplete = schema.replace('CHECK (balance_paise BETWEEN 0 AND 1000000000)', '');
    expect(incomplete).not.toBe(schema);
    const db = new Database(path);
    try {
      db.exec(incomplete);
      db.pragma('user_version = 2');
    } finally {
      db.close();
    }
    const before = readFileSync(path);

    expect(() => openDb(path)).toThrow(`${path} has an unsupported schema`);
    expect(readFileSync(path)).toEqual(before);
  });
});

it('rejects non-SQLite data with the same unsupported-schema guidance', () => {
  withDbPath(path => {
    const content = 'not a SQLite database';
    writeFileSync(path, content);

    expect(() => openDb(path)).toThrow(`${path} has an unsupported schema`);
    expect(readFileSync(path, 'utf8')).toBe(content);
  });
});

it('refuses a version 1 database before any write', () => {
  withDbPath(path => {
    const v1 = new Database(path);
    try {
      v1.exec(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
          name TEXT,
          balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise BETWEEN 0 AND 1000000000),
          created_at TEXT NOT NULL
        ) STRICT;
        PRAGMA user_version = 1;
      `);
    } finally {
      v1.close();
    }
    const before = readFileSync(path);

    expect(() => openDb(path)).toThrow(`${path} has an unsupported schema`);
    expect(readFileSync(path)).toEqual(before);
  });
});
