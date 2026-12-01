import type { Client } from '@libsql/client';
import type { DbConfig, WalletDb } from './contracts.ts';

const MAX_AMOUNT: typeof import('./contracts.ts').MAX_AMOUNT = 100_000_000;
const MAX_BALANCE: typeof import('./contracts.ts').MAX_BALANCE = 1_000_000_000;
export const SCHEMA_VERSION = 3;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Busy timeout for file: connections. The plan asks for 5000, but the native driver runs BEGIN synchronously, so a
 * timeout blocks the whole event loop and a same-process writer can never commit while another BEGIN waits (probe:
 * 5.2 s stall, then SQLITE_BUSY). 0 makes BEGIN fail at once and lets transaction()'s async retry do the waiting.
 */
export const FILE_BUSY_TIMEOUT_MS = 0;

/** Expected DDL, exactly as SQLite stores it (without IF NOT EXISTS). Order is the creation order. */
const TABLES: Record<string, string> = {
  accounts: `CREATE TABLE accounts (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    name TEXT,
    balance_paise INTEGER NOT NULL DEFAULT 0
      CHECK (balance_paise BETWEEN 0 AND ${MAX_BALANCE}),
    created_at TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE
      CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*')
  ) STRICT`,
  transfers: `CREATE TABLE transfers (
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
  ) STRICT`,
  ledger_entries: `CREATE TABLE ledger_entries (
    id INTEGER PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES transfers(transaction_id),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    delta_paise INTEGER NOT NULL
      CHECK (delta_paise <> 0 AND delta_paise BETWEEN -${MAX_AMOUNT} AND ${MAX_AMOUNT}),
    created_at TEXT NOT NULL,
    UNIQUE (transaction_id, account_id)
  ) STRICT`,
  idempotency_keys: `CREATE TABLE idempotency_keys (
    key TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (key, endpoint)
  ) STRICT`,
  schema_meta: `CREATE TABLE schema_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL
  ) STRICT`,
};

const normalise = (sql: string) => sql.replace(/\s+/g, ' ').trim().toLowerCase();
const expected = new Map(Object.entries(TABLES).map(([name, sql]) => [name, normalise(sql)]));

export class SchemaError extends Error {
  readonly reason: 'uninitialised' | 'unsupported';
  constructor(reason: 'uninitialised' | 'unsupported', message: string) {
    super(message);
    this.name = 'SchemaError';
    this.reason = reason;
  }
}

const UNSUPPORTED = 'The database has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.';
const UNINITIALISED = 'The database has no wallet schema. Run `npm run db:init` against it.';

const isFile = (db: WalletDb) => db.protocol === 'file';
const code = (error: unknown) => (error as { code?: unknown } | null)?.code;

/** Application objects in sqlite_schema (internal sqlite_* objects excluded). A plain read, no writes. */
async function readSchema(db: WalletDb) {
  try {
    const { rows } = await db.execute(
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    );
    return rows.map(r => ({ type: String(r.type), name: String(r.name), sql: r.sql === null ? '' : String(r.sql) }));
  } catch (error) {
    if (/^SQLITE_(NOTADB|CORRUPT)/.test(String(code(error)))) throw new SchemaError('unsupported', UNSUPPORTED);
    throw error;
  }
}

function matchesExpected(objects: Awaited<ReturnType<typeof readSchema>>) {
  return objects.length === expected.size
    && objects.every(o => o.type === 'table' && expected.get(o.name) === normalise(o.sql));
}

export async function verifySchema(db: WalletDb): Promise<void> {
  const objects = await readSchema(db);
  if (objects.length === 0) throw new SchemaError('uninitialised', UNINITIALISED);
  if (!matchesExpected(objects)) throw new SchemaError('unsupported', UNSUPPORTED);

  const { rows } = await db.execute('SELECT id, version FROM schema_meta');
  if (rows.length !== 1 || Number(rows[0].id) !== 1 || Number(rows[0].version) !== SCHEMA_VERSION) {
    throw new SchemaError('unsupported', UNSUPPORTED);
  }
  if (isFile(db) && Number((await db.execute('PRAGMA foreign_keys')).rows[0].foreign_keys) !== 1) {
    throw new SchemaError('unsupported', 'Foreign keys are not enforced on this database connection.');
  }
}

const isBusy = (error: unknown) => /^SQLITE_(BUSY|LOCKED)/.test(String(code(error)));

export async function initializeSchema(db: WalletDb): Promise<void> {
  const objects = await readSchema(db);
  if (objects.length > 0 && !matchesExpected(objects)) throw new SchemaError('unsupported', UNSUPPORTED);
  if (objects.length === 0) {
    const statements = [
      ...Object.values(TABLES).map(sql => sql.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ')),
      { sql: 'INSERT OR IGNORE INTO schema_meta (id, version) VALUES (1, ?)', args: [BigInt(SCHEMA_VERSION)] },
    ];
    // One atomic write batch. The DDL is idempotent, so a concurrent initialiser is harmless and BEGIN may be retried.
    for (let attempt = 1; ; attempt++) {
      try {
        await db.batch(statements, 'write');
        break;
      } catch (error) {
        if (isBusy(error) && isFile(db)) db.reconnect(); // a busy failure poisons the pooled connection (probed)
        if (!isBusy(error) || attempt >= 3) throw error;
        await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 200));
      }
    }
  }
  await verifySchema(db);
}

export async function pruneIdempotency(db: WalletDb, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - IDEMPOTENCY_RETENTION_MS).toISOString();
  const result = await db.execute({ sql: 'DELETE FROM idempotency_keys WHERE created_at < ?', args: [cutoff] });
  return result.rowsAffected;
}

function filePath(url: string) {
  return url.startsWith('file:') ? url.slice('file:'.length) : url;
}

async function createWalletClient(config: DbConfig): Promise<{ client: Client; local: boolean }> {
  const url = config.url;
  const local = url.startsWith('file:') || url === ':memory:';
  if (local) {
    // Dynamic import: the native module is loaded only for local databases, never on Vercel.
    const { createClient } = await import('@libsql/client');
    return { client: createClient({ url, intMode: 'number', timeout: FILE_BUSY_TIMEOUT_MS }), local };
  }
  const { createClient } = await import('@libsql/client/web');
  return { client: createClient({ url, authToken: config.authToken, intMode: 'number' }), local };
}

export async function openDatabase(config: DbConfig, options: { initialize?: boolean } = {}): Promise<WalletDb> {
  const { client, local } = await createWalletClient(config);
  try {
    // Order matters: nothing below writes (not even the journal mode) until the schema is known to be ours or empty.
    const objects = await readSchema(client);
    if (objects.length === 0) {
      if (!(local && options.initialize)) throw new SchemaError('uninitialised', UNINITIALISED);
      await applyFilePragmas(client, local);
      await initializeSchema(client);
    } else {
      await verifySchema(client);
      await applyFilePragmas(client, local);
    }
    await pruneIdempotency(client);
    return client;
  } catch (error) {
    client.close();
    if (error instanceof SchemaError && local && config.url.startsWith('file:') && error.reason === 'unsupported') {
      throw new SchemaError('unsupported', `${filePath(config.url)} has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.`);
    }
    throw error;
  }
}

/** WAL persists in the file; synchronous and foreign_keys are per connection and already default to FULL and ON (probed). */
async function applyFilePragmas(client: Client, local: boolean) {
  if (!local) return;
  await client.execute('PRAGMA journal_mode = WAL');
  await client.execute('PRAGMA synchronous = FULL');
  await client.execute('PRAGMA foreign_keys = ON');
}

const REMOTE = /^(libsql|https?|wss?):\/\//i;

export function dbConfigFromEnv(env: Readonly<Record<string, string | undefined>>): DbConfig {
  const turso = env.TURSO_DATABASE_URL || undefined;
  const walletDb = env.WALLET_DB || undefined;
  if (turso && walletDb) {
    throw new Error('Both TURSO_DATABASE_URL and WALLET_DB are set. Set only one.');
  }
  if (env.VERCEL && !turso) throw new Error('TURSO_DATABASE_URL is required on Vercel.');
  if (turso) {
    if (!REMOTE.test(turso)) return { url: turso };
    const authToken = env.TURSO_AUTH_TOKEN || undefined;
    if (!authToken) throw new Error('TURSO_AUTH_TOKEN is required for a remote TURSO_DATABASE_URL.');
    return { url: turso, authToken };
  }
  const path = walletDb ?? 'wallet.db';
  return { url: path.startsWith('file:') || path === ':memory:' ? path : `file:${path}` };
}
