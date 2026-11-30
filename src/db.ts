import Database from 'better-sqlite3';

const MAX_AMOUNT: typeof import('./contracts.ts').MAX_AMOUNT = 100_000_000;
const MAX_BALANCE: typeof import('./contracts.ts').MAX_BALANCE = 1_000_000_000;
const SCHEMA_VERSION = 1;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    name TEXT,
    balance_paise INTEGER NOT NULL DEFAULT 0
      CHECK (balance_paise BETWEEN 0 AND ${MAX_BALANCE}),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS transfers (
    id INTEGER PRIMARY KEY,
    transaction_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('DEPOSIT', 'TRANSFER')),
    from_id INTEGER REFERENCES accounts(id),
    to_id INTEGER NOT NULL REFERENCES accounts(id),
    amount_paise INTEGER NOT NULL CHECK (amount_paise BETWEEN 1 AND ${MAX_AMOUNT}),
    created_at TEXT NOT NULL,
    CHECK (
      (type = 'DEPOSIT' AND from_id IS NULL)
      OR (type = 'TRANSFER' AND from_id IS NOT NULL AND from_id <> to_id)
    )
  ) STRICT;

  CREATE TABLE IF NOT EXISTS ledger_entries (
    id INTEGER PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES transfers(transaction_id),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    delta_paise INTEGER NOT NULL
      CHECK (delta_paise <> 0 AND delta_paise BETWEEN -${MAX_AMOUNT} AND ${MAX_AMOUNT}),
    created_at TEXT NOT NULL,
    UNIQUE (transaction_id, account_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (key, endpoint)
  ) STRICT;
`;

export function openDb(path = 'wallet.db'): Database.Database {
  const db = new Database(path);

  try {
    const { version, hasSchema } = db.prepare(`
      SELECT
        (SELECT user_version FROM pragma_user_version) AS version,
        EXISTS (SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*') AS hasSchema
    `).get() as { version: number; hasSchema: 0 | 1 };
    if (version !== SCHEMA_VERSION && (version !== 0 || hasSchema === 1)) {
      throw new Error(
        `${path} has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.`,
      );
    }

    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');

    db.transaction(() => {
      db.exec(schema);
      db.pragma(`user_version = ${SCHEMA_VERSION}`);
      const cutoff = new Date(Date.now() - IDEMPOTENCY_RETENTION_MS).toISOString();
      db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoff);
    }).immediate();

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export const openDatabase: typeof import('./contracts.ts').openDatabase = openDb;
