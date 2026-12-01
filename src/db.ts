import Database from 'better-sqlite3';

const MAX_AMOUNT: typeof import('./contracts.ts').MAX_AMOUNT = 100_000_000;
const MAX_BALANCE: typeof import('./contracts.ts').MAX_BALANCE = 1_000_000_000;
const SCHEMA_VERSION = 2;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

const schema = `
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    name TEXT,
    balance_paise INTEGER NOT NULL DEFAULT 0
      CHECK (balance_paise BETWEEN 0 AND ${MAX_BALANCE}),
    created_at TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE
      CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')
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

interface SchemaEntry {
  type: string | null;
  name: string | null;
  tbl_name: string | null;
  sql: string | null;
  version: number;
}

// Read the version and all schema objects in one SQLite snapshot.
const inspectSchema = `
  SELECT s.type, s.name, s.tbl_name, s.sql, v.user_version AS version
  FROM pragma_user_version AS v
  LEFT JOIN main.sqlite_schema AS s ON TRUE
  ORDER BY s.type, s.name
`;

function applicationSchema(entries: SchemaEntry[]) {
  return JSON.stringify(entries.filter(({ name }) => name !== null && !name.startsWith('sqlite_')));
}

const expectedSchema = (() => {
  const reference = new Database(':memory:');
  try {
    // SQLite stores its own canonical form of the original CREATE statements.
    reference.exec(schema);
    reference.pragma(`user_version = ${SCHEMA_VERSION}`);
    return applicationSchema(reference.prepare<[], SchemaEntry>(inspectSchema).all());
  } finally {
    reference.close();
  }
})();

export function openDb(path = 'wallet.db'): Database.Database {
  const db = new Database(path);
  const unsupportedSchema = () => new Error(
    `${path} has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.`,
  );

  try {
    const inspect = db.prepare<[], SchemaEntry>(inspectSchema);
    const needsInitialization = () => {
      const entries = inspect.all();
      if (entries.length === 1 && entries[0].version === 0 && entries[0].name === null) return true;
      if (applicationSchema(entries) !== expectedSchema) throw unsupportedSchema();
      return false;
    };

    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    needsInitialization();
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');

    db.transaction(() => {
      if (needsInitialization()) {
        db.exec(schema);
        db.pragma(`user_version = ${SCHEMA_VERSION}`);
      }
      const cutoff = new Date(Date.now() - IDEMPOTENCY_RETENTION_MS).toISOString();
      db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoff);
    }).immediate();

    return db;
  } catch (error) {
    db.close();
    if (error instanceof Database.SqliteError && /^(SQLITE_NOTADB|SQLITE_CORRUPT)(_|$)/.test(error.code)) {
      throw unsupportedSchema();
    }
    throw error;
  }
}

export const openDatabase: typeof import('./contracts.ts').openDatabase = openDb;
