import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { describe, expect, it } from 'vitest';
import type { AuditResponse } from '../src/contracts.ts';
import {
  dbConfigFromEnv, initializeSchema, openDatabase, pruneIdempotency, SchemaError, SCHEMA_VERSION, verifySchema,
} from '../src/db.ts';
import { createRepository } from '../src/repository/index.ts';
import { account, createWallet, deposit, rows, tempDir, track, transfer, TRANSFER_CREATED } from './support.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = 'test-token-not-a-real-credential';
const REMOTE = 'libsql://example-db.invalid';

const client = (path: string) => track(createClient({ url: `file:${path}`, intMode: 'number', timeout: 0 }));
/** Bytes of the main file plus the directory listing: a refused open must leave both untouched. */
const fingerprint = (directory: string, path: string) => ({
  bytes: readFileSync(path), files: readdirSync(directory).sort(),
});

describe('dbConfigFromEnv', () => {
  it('defaults to file:wallet.db and turns a WALLET_DB path into a file: URL', () => {
    expect(dbConfigFromEnv({})).toEqual({ url: 'file:wallet.db' });
    expect(dbConfigFromEnv({ WALLET_DB: '/tmp/x.db' })).toEqual({ url: 'file:/tmp/x.db' });
    expect(dbConfigFromEnv({ WALLET_DB: 'file:/tmp/x.db' })).toEqual({ url: 'file:/tmp/x.db' });
    expect(dbConfigFromEnv({ WALLET_DB: ':memory:' })).toEqual({ url: ':memory:' });
  });

  it('treats empty variables as unset', () => {
    expect(dbConfigFromEnv({ TURSO_DATABASE_URL: '', WALLET_DB: '', TURSO_AUTH_TOKEN: '' })).toEqual({ url: 'file:wallet.db' });
  });

  it('passes a remote URL and its token through, and ignores a token for a file: URL', () => {
    expect(dbConfigFromEnv({ TURSO_DATABASE_URL: REMOTE, TURSO_AUTH_TOKEN: TOKEN })).toEqual({ url: REMOTE, authToken: TOKEN });
    expect(dbConfigFromEnv({ TURSO_DATABASE_URL: 'file:/tmp/y.db', TURSO_AUTH_TOKEN: TOKEN })).toEqual({ url: 'file:/tmp/y.db' });
    expect(dbConfigFromEnv({ VERCEL: '1', TURSO_DATABASE_URL: REMOTE, TURSO_AUTH_TOKEN: TOKEN }).url).toBe(REMOTE);
  });

  it.each(['libsql://h.invalid', 'https://h.invalid', 'wss://h.invalid', 'LIBSQL://h.invalid'])(
    'refuses the remote URL %s without a token, and the message holds neither URL nor token', url => {
      const error = captured(() => dbConfigFromEnv({ TURSO_DATABASE_URL: url }));
      expect(error.message).toMatch(/TURSO_AUTH_TOKEN/);
      expect(error.message).not.toContain(url);
    });

  it('refuses TURSO_DATABASE_URL together with WALLET_DB, and never echoes the token', () => {
    const error = captured(() => dbConfigFromEnv({
      TURSO_DATABASE_URL: REMOTE, TURSO_AUTH_TOKEN: TOKEN, WALLET_DB: '/tmp/prod-lookalike.db',
    }));
    expect(error.message).toMatch(/Both TURSO_DATABASE_URL and WALLET_DB/);
    for (const secret of [TOKEN, REMOTE, '/tmp/prod-lookalike.db']) expect(error.message).not.toContain(secret);
  });

  it('refuses VERCEL without TURSO_DATABASE_URL (no /tmp or file fallback), even with a token or WALLET_DB set', () => {
    for (const env of [{ VERCEL: '1' }, { VERCEL: '1', TURSO_AUTH_TOKEN: TOKEN }, { VERCEL: '1', WALLET_DB: '/tmp/x.db', TURSO_AUTH_TOKEN: TOKEN }]) {
      const error = captured(() => dbConfigFromEnv(env));
      expect(error.message).toMatch(/TURSO_DATABASE_URL is required on Vercel/);
      expect(error.message).not.toContain(TOKEN);
    }
  });
});

function captured(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to throw');
}

describe('schema refusal writes nothing', () => {
  it('refuses an empty (uninitialised) file when initialize is not requested', async () => {
    const directory = tempDir();
    const path = join(directory, 'empty.sqlite');
    writeFileSync(path, '');
    const before = fingerprint(directory, path);

    const error = await openDatabase({ url: `file:${path}` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SchemaError);
    expect((error as SchemaError).reason).toBe('uninitialised');
    expect((error as SchemaError).message).toMatch(/db:init/);
    expect(fingerprint(directory, path)).toEqual(before);
    expect(before.bytes.length).toBe(0);
  });

  it('refuses a verified-empty file without initialize also when only initialize is false', async () => {
    const directory = tempDir();
    const path = join(directory, 'empty2.sqlite');
    writeFileSync(path, '');
    await expect(openDatabase({ url: `file:${path}` }, { initialize: false })).rejects.toMatchObject({ reason: 'uninitialised' });
    expect(readFileSync(path).length).toBe(0);
  });

  /** Builds each unsupported database WITHOUT WAL, so the refused open has no excuse to create -wal/-shm files. */
  const unsupported: [string, (path: string) => Promise<void>][] = [
    ['a v2-style database (current tables, user_version 2, no schema_meta)', async path => {
      const db = client(path);
      await initializeSchema(db);
      await db.execute('DROP TABLE schema_meta');
      await db.execute('PRAGMA user_version = 2');
    }],
    ['a wrong schema_meta version', async path => {
      const db = client(path);
      await initializeSchema(db);
      await db.execute('UPDATE schema_meta SET version = 2');
    }],
    ['an extra application table', async path => {
      const db = client(path);
      await initializeSchema(db);
      await db.execute('CREATE TABLE extra (id INTEGER PRIMARY KEY) STRICT');
    }],
    ['an extra index', async path => {
      const db = client(path);
      await initializeSchema(db);
      await db.execute('CREATE INDEX extra_idx ON transfers (created_at)');
    }],
    ['a table whose DDL lost its primary key', async path => {
      const db = client(path);
      await initializeSchema(db);
      await db.execute('DROP TABLE idempotency_keys');
      await db.execute(`CREATE TABLE idempotency_keys (key TEXT NOT NULL, endpoint TEXT NOT NULL, fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL, created_at TEXT NOT NULL) STRICT`);
    }],
    ['an unrelated table only', async path => {
      const db = client(path);
      await db.execute('CREATE TABLE accounts (id INTEGER PRIMARY KEY)');
    }],
    ['a file that is not a database', async path => {
      writeFileSync(path, Buffer.from('this is definitely not a sqlite database '.repeat(40)));
    }],
  ];

  it.each(unsupported)('refuses %s with reason unsupported, with initialize requested, and changes no byte', async (_name, build) => {
    const directory = tempDir();
    const path = join(directory, 'bad.sqlite');
    await build(path);
    const before = fingerprint(directory, path);

    for (const options of [{ initialize: true }, undefined]) {
      const error = await openDatabase({ url: `file:${path}` }, options).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SchemaError);
      expect((error as SchemaError).reason).toBe('unsupported');
      expect((error as SchemaError).message).toMatch(/unsupported schema/);
    }
    expect(fingerprint(directory, path)).toEqual(before);
  });

  it('initializeSchema also refuses (and writes nothing to) an unsupported database', async () => {
    const directory = tempDir();
    const path = join(directory, 'bad2.sqlite');
    const db = client(path);
    await db.execute('CREATE TABLE accounts (id INTEGER PRIMARY KEY)');
    const before = fingerprint(directory, path);
    await expect(initializeSchema(db)).rejects.toMatchObject({ reason: 'unsupported' });
    expect(fingerprint(directory, path)).toEqual(before);
  });

  it('verifySchema is read-only and accepts exactly the initialised schema', async () => {
    const directory = tempDir();
    const path = join(directory, 'ok.sqlite');
    const db = client(path);
    await expect(verifySchema(db)).rejects.toMatchObject({ reason: 'uninitialised' });
    await initializeSchema(db);
    const before = fingerprint(directory, path);
    await verifySchema(db);
    await verifySchema(db);
    expect(fingerprint(directory, path)).toEqual(before);
    expect(await rows(db, 'SELECT id, version FROM schema_meta')).toEqual([{ id: 1, version: SCHEMA_VERSION }]);
  });

  it('initialises a verified-empty file when asked, and reopens it without change', async () => {
    const path = join(tempDir(), 'new.sqlite');
    const first = track(await openDatabase({ url: `file:${path}` }, { initialize: true }));
    expect(await rows(first, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
    first.close();
    const second = track(await openDatabase({ url: `file:${path}` }));
    expect(await rows(second, 'SELECT version FROM schema_meta')).toEqual([{ version: 3 }]);
  });

  it('prunes only idempotency keys older than 24 hours, leaving transfers and ledger', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    await deposit(wallet.api, a.id, 500);
    const insert = (k: string, at: string) => wallet.db.execute({
      sql: 'INSERT INTO idempotency_keys (key, endpoint, fingerprint, response_json, created_at) VALUES (?, ?, ?, ?, ?)',
      args: [k, 'POST /transfers', 'f', '{}', at],
    });
    const now = new Date('2026-06-02T12:00:00.000Z');
    await insert('old-key-00000001', '2026-06-01T11:59:59.999Z');
    await insert('edge-key-0000001', '2026-06-01T12:00:00.000Z');
    await insert('new-key-00000001', '2026-06-02T11:00:00.000Z');
    const before = await rows<{ n: number }>(wallet.db, 'SELECT (SELECT COUNT(*) FROM transfers) AS n');

    expect(await pruneIdempotency(wallet.db, now)).toBe(1);
    const left = (await rows<{ key: string }>(wallet.db, "SELECT key FROM idempotency_keys WHERE key LIKE '%-key-0%' ORDER BY key")).map(r => r.key);
    expect(left).toEqual(['edge-key-0000001', 'new-key-00000001']);
    expect(await rows(wallet.db, 'SELECT (SELECT COUNT(*) FROM transfers) AS n')).toEqual(before);
  });
});

describe('db:init (scripts/db-init.ts)', () => {
  // A minimal environment: no inherited TURSO_* or VERCEL, so a real credential can never reach the script.
  const env = (extra: Record<string, string>) => ({ PATH: process.env.PATH ?? '', ...extra });
  const args = ['--import', 'tsx', join(root, 'scripts/db-init.ts')];
  const runSync = (extra: Record<string, string>) => spawnSync(process.execPath, args, { cwd: root, env: env(extra), encoding: 'utf8' });
  const runAsync = async (extra: Record<string, string>) => {
    const child = spawn(process.execPath, args, { cwd: root, env: env(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const [status] = await once(child, 'close');
    return { status: status as number, output };
  };

  it('creates the schema, and a second run is an idempotent no-op that changes no byte', async () => {
    const directory = tempDir();
    const path = join(directory, 'init.sqlite');
    const first = runSync({ WALLET_DB: `file:${path}` });
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('Database schema is initialised and verified.');
    const before = fingerprint(directory, path);

    const second = runSync({ WALLET_DB: `file:${path}` });
    expect(second.status).toBe(0);
    expect(fingerprint(directory, path)).toEqual(before);

    const db = client(path);
    await verifySchema(db);
    expect(await rows(db, 'SELECT id, version FROM schema_meta')).toEqual([{ id: 1, version: 3 }]);
  });

  // OBSERVED (reported): across ~40 trials about 1 in 10 concurrent runs of two PROCESSES exits 1 because one hits
  // SQLITE_BUSY (client timeout is 0; the retry in initializeSchema covers only the write batch, not the schema reads),
  // printing the generic failure message. The plan's claim is that concurrent runs cannot CORRUPT the schema, so this
  // test asserts that: at least one run succeeds, any failure is the generic message, and the file is then a valid,
  // initialised database (a re-run is a no-op success) with exactly one schema_meta row.
  it('never corrupts the schema when two processes initialise one empty file at once', async () => {
    const path = join(tempDir(), 'race.sqlite');
    const [a, b] = await Promise.all([runAsync({ WALLET_DB: `file:${path}` }), runAsync({ WALLET_DB: `file:${path}` })]);
    expect([a.status, b.status].filter(status => status === 0).length).toBeGreaterThanOrEqual(1);
    for (const run of [a, b]) {
      if (run.status !== 0) expect(run.output.trim()).toMatch(/^Database initialisation failed\. Check the database environment variables/);
    }
    const rerun = await runAsync({ WALLET_DB: `file:${path}` });
    expect(rerun.status).toBe(0);
    const db = client(path);
    await verifySchema(db);
    expect(await rows(db, 'SELECT id, version FROM schema_meta')).toEqual([{ id: 1, version: 3 }]);
  });

  it('survives two concurrent initializeSchema calls on separate clients', async () => {
    const path = join(tempDir(), 'race2.sqlite');
    const a = client(path);
    const b = client(path);
    await Promise.all([initializeSchema(a), initializeSchema(b)]);
    await verifySchema(a);
    expect(await rows(b, 'SELECT COUNT(*) AS n FROM schema_meta')).toEqual([{ n: 1 }]);
  });

  it('refuses an unsupported database with a generic message and leaves it untouched', async () => {
    const directory = tempDir();
    const path = join(directory, 'old.sqlite');
    const old = client(path);
    await old.execute('CREATE TABLE accounts (id INTEGER PRIMARY KEY)');
    old.close();
    const before = fingerprint(directory, path);
    const result = runSync({ WALLET_DB: `file:${path}` });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/\(unsupported schema\)/);
    expect(fingerprint(directory, path)).toEqual(before);
  });

  it('fails fast on bad configuration without printing the URL or token, and without touching the network', () => {
    const cases: Record<string, string>[] = [
      { TURSO_DATABASE_URL: REMOTE },
      { TURSO_DATABASE_URL: REMOTE, TURSO_AUTH_TOKEN: TOKEN, WALLET_DB: '/tmp/never-created-by-test.db' },
      { VERCEL: '1', TURSO_AUTH_TOKEN: TOKEN },
    ];
    for (const extra of cases) {
      const result = runSync(extra);
      const output = result.stdout + result.stderr;
      expect(result.status).toBe(1);
      expect(output).toContain('Database initialisation failed');
      for (const secret of [TOKEN, REMOTE, 'example-db.invalid']) expect(output).not.toContain(secret);
    }
    expect(existsSync('/tmp/never-created-by-test.db')).toBe(false);
  });
});

describe('integers and constraints on a libSQL file', () => {
  it('stores every money and id column as an INTEGER (bigint binding), never REAL', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    const b = await account(wallet.api);
    await deposit(wallet.api, a.id, 12_345);
    await transfer(wallet.api, { from: a.id, to: b.id, amount: 2_345 }).expect(TRANSFER_CREATED);

    const types = async (sql: string) => Object.values((await rows<Record<string, string>>(wallet.db, sql))[0]);
    expect(await types('SELECT typeof(id) a, typeof(balance_paise) b FROM accounts WHERE id = ' + a.id)).toEqual(['integer', 'integer']);
    expect(await types('SELECT DISTINCT typeof(id) a, typeof(from_id) b, typeof(to_id) c, typeof(amount_paise) d FROM transfers WHERE type = \'TRANSFER\'')).toEqual(['integer', 'integer', 'integer', 'integer']);
    expect(await types('SELECT DISTINCT typeof(delta_paise) a, typeof(account_id) b FROM ledger_entries')).toEqual(['integer', 'integer']);
    expect(await rows(wallet.db, 'SELECT COUNT(*) AS n FROM accounts WHERE typeof(balance_paise) <> \'integer\'')).toEqual([{ n: 0 }]);
    expect(await rows(wallet.db, 'SELECT COUNT(*) AS n FROM ledger_entries WHERE typeof(delta_paise) <> \'integer\'')).toEqual([{ n: 0 }]);
    const body = (await wallet.api.get(`/accounts/${a.id}`).set('Authorization', `Bearer ${a.token}`).expect(200)).body;
    expect(Number.isSafeInteger(body.balance) && Number.isSafeInteger(body.id)).toBe(true);
    expect(body.balance).toBe(10_000);
  });

  it('enforces the balance CHECK constraints on the file database', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    await expect(wallet.db.execute({ sql: 'UPDATE accounts SET balance_paise = ? WHERE id = ?', args: [-1n, BigInt(a.id)] }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_CONSTRAINT/) });
    await expect(wallet.db.execute({ sql: 'UPDATE accounts SET balance_paise = ? WHERE id = ?', args: [1_000_000_001n, BigInt(a.id)] }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_CONSTRAINT/) });
    expect(await rows(wallet.db, 'SELECT balance_paise FROM accounts')).toEqual([{ balance_paise: 0 }]);
  });

  // Foreign-key probe (plan: "records what happens"). Observed on a local file: enforced on the client connection
  // and on the connection a write transaction owns.
  it('rejects an orphan ledger row through the client and through a write transaction', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    const orphan = {
      sql: 'INSERT INTO ledger_entries (transaction_id, account_id, delta_paise, created_at) VALUES (?, ?, ?, ?)',
      args: ['TXN-NO-SUCH-TRANSFER', BigInt(a.id), 5n, '2026-01-01T00:00:00.000Z'],
    };
    await expect(wallet.db.execute(orphan)).rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_CONSTRAINT/) });
    const tx = await wallet.db.transaction('write');
    try {
      await expect(tx.execute(orphan)).rejects.toMatchObject({ code: expect.stringMatching(/^SQLITE_CONSTRAINT/) });
    } finally {
      await tx.rollback();
      tx.close();
    }
    expect(await rows(wallet.db, 'SELECT COUNT(*) AS n FROM ledger_entries')).toEqual([{ n: 0 }]);
  });
});

describe('audit sums are decimal strings', () => {
  it('returns the three sums as strings and the counts as numbers, over HTTP and through the repository', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    const b = await account(wallet.api);
    await deposit(wallet.api, a.id, 7_000);
    await transfer(wallet.api, { from: a.id, to: b.id, amount: 3_000 }).expect(TRANSFER_CREATED);

    const audit: AuditResponse = (await wallet.api.get('/audit').expect(200)).body;
    for (const field of ['total_balance_paise', 'total_deposited_paise', 'transfer_ledger_sum_paise'] as const) {
      expect(typeof audit[field]).toBe('string');
      expect(audit[field]).toMatch(/^-?\d+$/);
    }
    for (const field of ['transfer_ledger_mismatch_count', 'account_balance_mismatch_count', 'negative_balance_count'] as const) {
      expect(typeof audit[field]).toBe('number');
    }
    expect(audit).toMatchObject({ total_balance_paise: '7000', total_deposited_paise: '7000', transfer_ledger_sum_paise: '0', ok: true });

    const snapshot = await createRepository(wallet.db).auditSnapshot();
    expect(typeof snapshot.total_balance_paise).toBe('string');
    expect(snapshot.total_balance_paise).toBe('7000');
  });

  it('reports ok:false for a tampered ledger, so the audit is not vacuous', async () => {
    const wallet = await createWallet();
    const a = await account(wallet.api);
    await deposit(wallet.api, a.id, 500);
    await wallet.db.execute('UPDATE ledger_entries SET delta_paise = 400');
    const audit: AuditResponse = (await wallet.api.get('/audit').expect(200)).body;
    expect(audit.ok).toBe(false);
    expect(audit.transfer_ledger_mismatch_count + audit.account_balance_mismatch_count).toBeGreaterThan(0);
  });
});
