import { createClient } from '@libsql/client';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { WalletDb } from '../../contracts.ts';
import { dbConfigFromEnv, initializeSchema, openDatabase, pruneIdempotency, SchemaError, verifySchema } from '../../db.ts';
import { createRepository } from '../index.ts';
import { tempDb, tempPath, track } from './tempdb.ts';

const open = (path: string, initialize = true) => openDatabase({ url: `file:${path}` }, { initialize });
const raw = (path: string) => track(createClient({ url: `file:${path}`, intMode: 'number' }));
const names = async (db: WalletDb) =>
  (await db.execute("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")).rows.map(r => r.name);

/** Rebuilds exactly the version 2 shape: the four tables, no schema_meta, PRAGMA user_version = 2. */
async function makeV2(path: string) {
  const { db } = await tempDb(path);
  await db.execute('DROP TABLE schema_meta');
  await db.execute('PRAGMA user_version = 2');
  db.close();
}

const unsupported = (path: string) => `${path} has an unsupported schema`;

it('names the unsupported database and leaves its data intact', async () => {
  const path = tempPath('older wallet.db');
  const legacy = raw(path);
  await legacy.executeMultiple(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL);
    INSERT INTO accounts (balance) VALUES (100);
  `);
  legacy.close();
  const before = readFileSync(path);

  const failure = await open(path).catch(error => error);
  expect(failure).toBeInstanceOf(SchemaError);
  expect(failure.reason).toBe('unsupported');
  expect(failure.message).toBe(
    `${path} has an unsupported schema (probably from an older version). Move or delete it, or set WALLET_DB to a new path.`,
  );
  expect(readFileSync(path)).toEqual(before);
});

it('refuses an existing version 2 wallet.db (user_version 2, no schema_meta) and leaves it unmodified', async () => {
  const path = tempPath();
  await makeV2(path);
  const before = readFileSync(path);

  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(unsupported(path)) });
  expect(readFileSync(path)).toEqual(before);
  await expect(open(path, false)).rejects.toMatchObject({ reason: 'unsupported' });
  expect(readFileSync(path)).toEqual(before);
});

it('initializes a zero-byte database with the complete versioned schema', async () => {
  const path = tempPath();
  writeFileSync(path, '');
  const { db } = await tempDb(path);
  expect((await db.execute('PRAGMA journal_mode')).rows[0].journal_mode).toBe('wal');
  expect((await db.execute('PRAGMA synchronous')).rows[0].synchronous).toBe(2);
  expect((await db.execute('PRAGMA foreign_keys')).rows[0].foreign_keys).toBe(1);
  expect(await names(db)).toEqual(['accounts', 'idempotency_keys', 'ledger_entries', 'schema_meta', 'transfers']);
  expect((await db.execute('SELECT id, version FROM schema_meta')).rows.map(r => ({ ...r }))).toEqual([{ id: 1, version: 3 }]);
  expect((await db.execute('PRAGMA user_version')).rows[0].user_version).toBe(0);
  await verifySchema(db);
});

it('reopens a valid database without changing its stored account', async () => {
  const path = tempPath();
  const first = await open(path);
  await first.execute({
    sql: 'INSERT INTO accounts (name, created_at, token_hash) VALUES (?, ?, ?)',
    args: ['Alice', '2026-01-01T00:00:00.000Z', 'a'.repeat(64)],
  });
  first.close();

  const reopened = track(await open(path));
  expect((await reopened.execute('SELECT name, balance_paise FROM accounts')).rows.map(r => ({ ...r })))
    .toEqual([{ name: 'Alice', balance_paise: 0 }]);
});

it.each([
  ['missing table', 'DROP TABLE ledger_entries'],
  ['altered table', 'ALTER TABLE accounts ADD COLUMN nickname TEXT'],
  ['unexpected version', 'UPDATE schema_meta SET version = 4'],
  ['extra schema_meta row', 'ALTER TABLE schema_meta RENAME TO schema_meta_old'],
  ['extra object', 'CREATE INDEX extra_index ON accounts (name)'],
])('rejects a database with %s without changing it', async (_description, change) => {
  const path = tempPath();
  const { db } = await tempDb(path);
  await db.execute(change);
  db.close();
  const before = readFileSync(path);

  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(unsupported(path)) });
  expect(readFileSync(path)).toEqual(before);
});

it('rejects a schema_meta table with two rows', async () => {
  const path = tempPath();
  const { db } = await tempDb(path);
  await db.execute('PRAGMA ignore_check_constraints = ON');
  await db.execute('INSERT INTO schema_meta (id, version) VALUES (2, 3)');
  db.close();
  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported' });
});

it('rejects versioned tables with a missing balance CHECK constraint', async () => {
  const path = tempPath();
  const reference = await tempDb();
  const definitions = (await reference.db.execute(
    "SELECT sql FROM sqlite_schema WHERE type = 'table' ORDER BY rowid",
  )).rows.map(r => String(r.sql));
  const schema = definitions.join(';\n');
  const incomplete = schema.replace('CHECK (balance_paise BETWEEN 0 AND 1000000000)', '');
  expect(incomplete).not.toBe(schema);
  const db = raw(path);
  await db.executeMultiple(`${incomplete}; INSERT INTO schema_meta (id, version) VALUES (1, 3);`);
  db.close();
  const before = readFileSync(path);

  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(unsupported(path)) });
  expect(readFileSync(path)).toEqual(before);
});

it('rejects non-SQLite data with the same unsupported-schema guidance', async () => {
  const path = tempPath();
  const content = 'not a SQLite database';
  writeFileSync(path, content);

  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(unsupported(path)) });
  expect(readFileSync(path, 'utf8')).toBe(content);
});

it('refuses a version 1 database before any write', async () => {
  const path = tempPath();
  const v1 = raw(path);
  await v1.executeMultiple(`
    CREATE TABLE accounts (
      id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
      name TEXT,
      balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise BETWEEN 0 AND 1000000000),
      created_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version = 1;
  `);
  v1.close();
  const before = readFileSync(path);

  await expect(open(path)).rejects.toMatchObject({ reason: 'unsupported', message: expect.stringContaining(unsupported(path)) });
  expect(readFileSync(path)).toEqual(before);
});

describe('uninitialised databases', () => {
  it('an empty database is refused with reason uninitialised and no writes unless initialize is true', async () => {
    const path = tempPath();
    writeFileSync(path, '');
    await expect(open(path, false)).rejects.toMatchObject({ name: 'SchemaError', reason: 'uninitialised' });
    expect(statSync(path).size).toBe(0);
  });

  it('verifySchema on an empty database rejects uninitialised and writes nothing', async () => {
    const path = tempPath();
    const db = raw(path);
    await expect(verifySchema(db)).rejects.toMatchObject({ reason: 'uninitialised' });
    expect(statSync(path).size).toBe(0);
  });

  it('initializeSchema refuses a foreign schema without writing, and is a no-op on the expected one', async () => {
    const foreign = tempPath();
    const db = raw(foreign);
    await db.execute('CREATE TABLE other (x INTEGER)');
    const before = readFileSync(foreign);
    await expect(initializeSchema(db)).rejects.toMatchObject({ reason: 'unsupported' });
    expect(readFileSync(foreign)).toEqual(before);

    const { db: ready } = await tempDb();
    await initializeSchema(ready);
    await initializeSchema(ready);
    expect((await ready.execute('SELECT COUNT(*) AS n FROM schema_meta')).rows[0].n).toBe(1);
  });

  it('concurrent initializeSchema calls (one client and separate clients) leave one valid schema', async () => {
    const path = tempPath();
    const clients = [raw(path), raw(path), raw(path)];
    await Promise.all([...clients, ...clients].map(client => initializeSchema(client)));
    await verifySchema(clients[0]);
    expect((await clients[0].execute('SELECT COUNT(*) AS n FROM schema_meta')).rows[0].n).toBe(1);
  });

  it('initializeSchema is atomic: a failing batch leaves no tables behind', async () => {
    const path = tempPath();
    const db = raw(path);
    // A view named like a table makes CREATE TABLE IF NOT EXISTS skip, so force a failure with a conflicting object.
    await db.execute('CREATE VIEW schema_meta AS SELECT 1 AS id, 3 AS version');
    await expect(initializeSchema(db)).rejects.toMatchObject({ reason: 'unsupported' });
    expect((await names(db))).toEqual([]);
  });
});

describe('foreign keys', () => {
  it('are enforced inside a transaction', async () => {
    const { db } = await tempDb();
    await expect(createRepository(db).transaction(async tx => {
      await tx.insertTransfer({
        transaction_id: 'TXN-ORPHAN', type: 'DEPOSIT', from_id: null, to_id: 999, amount_paise: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      });
    })).rejects.toThrow(/FOREIGN KEY/);
  });

  it('transaction() rejects when its own connection reports foreign_keys = 0', async () => {
    const { db } = await tempDb();
    await db.execute('PRAGMA foreign_keys = OFF');
    await expect(createRepository(db).transaction(async () => 'ran')).rejects.toThrow('Foreign keys');
    await expect(verifySchema(db)).rejects.toMatchObject({ reason: 'unsupported' });
  });
});

describe('real SQLITE_BUSY on one file', () => {
  it('fails after 3 BEGIN attempts while another client holds the write lock', async () => {
    const path = tempPath();
    const { db: holder } = await tempDb(path);
    const other = track(await open(path));
    const lock = await holder.transaction('write');
    try {
      const started = Date.now();
      await expect(createRepository(other).transaction(async () => 'never')).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await lock.rollback();
    }
    // The failed BEGIN must not poison the client (libsql 0.18.0 leaves the connection unusable; reconnect() heals it).
    const repository = createRepository(other);
    expect(await repository.transaction(async tx => {
      await tx.saveIdempotency({
        key: 'after-busy-1', endpoint: 'POST /transfers', fingerprint: 'f', response_json: '{}', created_at: '2026-01-01T00:00:00.000Z',
      });
      return 'committed';
    })).toBe('committed');
  });

  it('succeeds when the lock is released during the retries', async () => {
    const path = tempPath();
    const { db: holder } = await tempDb(path);
    const other = track(await open(path));
    const lock = await holder.transaction('write');
    setTimeout(() => { void lock.commit(); }, 100);
    expect(await createRepository(other).transaction(async () => 'ran')).toBe('ran');
  });
});

describe('token hash', () => {
  it('has a NOT NULL UNIQUE token_hash column served by its unique index', async () => {
    const { db } = await tempDb();
    const columns = (await db.execute("SELECT name, \"notnull\" FROM pragma_table_info('accounts') WHERE name = 'token_hash'")).rows;
    expect(columns.map(r => ({ ...r }))).toEqual([{ name: 'token_hash', notnull: 1 }]);
    const plan = (await db.execute({
      sql: 'EXPLAIN QUERY PLAN SELECT id FROM accounts WHERE token_hash = ?', args: ['a'.repeat(64)],
    })).rows.map(r => String(r.detail)).join(' ');
    expect(plan).toMatch(/USING (COVERING )?INDEX sqlite_autoindex_accounts/);
  });
});

describe('pruneIdempotency', () => {
  const row = (key: string, created_at: string) => ({
    sql: "INSERT INTO idempotency_keys (key, endpoint, fingerprint, response_json, created_at) VALUES (?, 'POST /transfers', 'f', '{}', ?)",
    args: [key, created_at],
  });
  const now = new Date('2026-01-02T12:00:00.000Z');

  it('deletes keys strictly older than 24 hours and keeps the cutoff, newer keys, transfers and ledger', async () => {
    const { db } = await tempDb();
    const repository = createRepository(db);
    const account = await repository.createAccount('A', '2026-01-01T00:00:00.000Z', 'a'.repeat(64));
    await repository.transaction(async tx => {
      await tx.insertTransfer({
        transaction_id: 'TXN-OLD', type: 'DEPOSIT', from_id: null, to_id: account.id, amount_paise: 5,
        created_at: '2025-12-01T00:00:00.000Z',
      });
      await tx.applyMovement(account.id, 5, 'TXN-OLD');
    });
    await db.batch([
      row('key-old-0001', '2026-01-01T11:59:59.999Z'),
      row('key-edge-001', '2026-01-01T12:00:00.000Z'),
      row('key-new-0001', '2026-01-02T11:00:00.000Z'),
    ], 'write');

    expect(await pruneIdempotency(db, now)).toBe(1);
    expect((await db.execute('SELECT key FROM idempotency_keys ORDER BY key')).rows.map(r => r.key))
      .toEqual(['key-edge-001', 'key-new-0001']);
    expect(await repository.getTransfer('TXN-OLD')).toBeDefined();
    expect((await db.execute('SELECT COUNT(*) AS n FROM ledger_entries')).rows[0].n).toBe(1);
    expect(await pruneIdempotency(db, now)).toBe(0);
  });

  it('runs at open', async () => {
    const path = tempPath();
    const { db } = await tempDb(path);
    await db.execute(row('key-stale-01', '2000-01-01T00:00:00.000Z'));
    await db.execute(row('key-fresh-01', new Date().toISOString()));
    db.close();
    const reopened = track(await open(path));
    expect((await reopened.execute('SELECT key FROM idempotency_keys')).rows.map(r => r.key)).toEqual(['key-fresh-01']);
  });
});

describe('dbConfigFromEnv', () => {
  const secret = 'tok-SECRET-value';
  const remote = 'libsql://wallet-example.turso.io';

  it('defaults to file:wallet.db and turns WALLET_DB paths into file: URLs', () => {
    expect(dbConfigFromEnv({})).toEqual({ url: 'file:wallet.db' });
    expect(dbConfigFromEnv({ WALLET_DB: '/tmp/x.db' })).toEqual({ url: 'file:/tmp/x.db' });
    expect(dbConfigFromEnv({ WALLET_DB: 'file:y.db' })).toEqual({ url: 'file:y.db' });
    expect(dbConfigFromEnv({ WALLET_DB: ':memory:' })).toEqual({ url: ':memory:' });
  });

  it('reads the Turso URL and token', () => {
    expect(dbConfigFromEnv({ TURSO_DATABASE_URL: remote, TURSO_AUTH_TOKEN: secret })).toEqual({ url: remote, authToken: secret });
    expect(dbConfigFromEnv({ TURSO_DATABASE_URL: 'file:local.db' })).toEqual({ url: 'file:local.db' });
  });

  it.each([
    ['both URL and WALLET_DB', { TURSO_DATABASE_URL: remote, TURSO_AUTH_TOKEN: secret, WALLET_DB: 'x.db' }],
    ['remote URL without a token', { TURSO_DATABASE_URL: remote }],
    ['VERCEL without a URL', { VERCEL: '1', WALLET_DB: 'x.db' }],
    ['VERCEL with nothing', { VERCEL: '1' }],
  ])('throws for %s, and the message holds no secret or URL', (_name, env) => {
    let message = '';
    try { dbConfigFromEnv(env); } catch (error) { message = (error as Error).message; }
    expect(message).not.toBe('');
    expect(message).not.toContain(secret);
    expect(message).not.toContain('wallet-example');
  });
});

it('verifySchema accepts a freshly opened database', async () => {
  const { db } = await tempDb();
  await verifySchema(db);
});
