import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResultSet } from '@libsql/client';
import supertest from 'supertest';
import { afterEach, expect } from 'vitest';
import type {
  AccountResponse, AppOptions, AuditResponse, CreateAccountRequest, CreateAccountResponse, DepositRequest,
  DepositResponse, ErrorCode, TransferRequest, WalletDb,
} from '../src/contracts.ts';
import { createApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';

const connections = new Set<WalletDb>();
const directories = new Set<string>();
export const TRANSFER_CREATED = 201;

// Account tokens by account ID. IDs repeat across the isolated per-test databases, so it is cleared after each test.
const tokens = new Map<number, string>();

afterEach(() => {
  tokens.clear();
  for (const db of connections) db.close();
  connections.clear();
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
});

/** A fresh temp directory, deleted after the test. */
export function tempDir(prefix = 'wallet-test-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.add(directory);
  return directory;
}

/** Registers a client so it is closed after the test. */
export function track<T extends WalletDb>(db: T): T {
  connections.add(db);
  return db;
}

/** Every wallet gets its own temp `file:` database (never :memory:, never wallet.db) unless a path is given. */
export async function createWallet(options?: AppOptions, path = join(tempDir(), 'test.sqlite')) {
  const url = `file:${path}`;
  const db = track(await openDatabase({ url }, { initialize: true }));
  const app = createApp(db, options);
  return { db, app, api: supertest(app), path, url };
}

type Wallet = Awaited<ReturnType<typeof createWallet>>;
type Api = Wallet['api'];

export function key() {
  return randomUUID();
}

export async function account(api: Api, body: CreateAccountRequest = {}): Promise<AccountResponse & { token: string }> {
  const response = await api.post('/accounts').send(body).expect(201);
  const created: CreateAccountResponse = response.body;
  expect(created.account.balance).toBe(0);
  tokens.set(created.account.id, created.token);
  return { ...created.account, token: created.token };
}

/** The token returned when the account was created in this test. */
export function tokenOf(id: number): string {
  const token = tokens.get(id);
  if (token === undefined) throw new Error(`no token recorded for account ${id}`);
  return token;
}

/** Authorization header value for an account created through account(). */
export function bearer(id: number): string {
  return `Bearer ${tokenOf(id)}`;
}

export async function deposit(
  api: Api, id: number, amount: number, idempotencyKey = key(), authorization = bearer(id),
): Promise<DepositResponse> {
  const body: DepositRequest = { amount };
  const response = await api.post(`/accounts/${id}/deposit`)
    .set('Authorization', authorization).set('Idempotency-Key', idempotencyKey).send(body).expect(200);
  return response.body;
}

export function transfer(api: Api, body: TransferRequest, idempotencyKey = key(), authorization = bearer(body.from)) {
  return api.post('/transfers').set('Authorization', authorization).set('Idempotency-Key', idempotencyKey).send(body);
}

export async function balance(api: Api, id: number): Promise<number> {
  const response = await api.get(`/accounts/${id}`).set('Authorization', bearer(id)).expect(200);
  return (response.body as AccountResponse).balance;
}

export function expectError(body: unknown, error: ErrorCode) {
  expect(body).toEqual({ error, message: expect.any(String) });
}

/** Plain objects for every row of a result (a libSQL Row is array-like; this keeps toEqual and JSON honest). */
export function plainRows<T = Record<string, unknown>>(result: ResultSet): T[] {
  return result.rows.map(row => Object.fromEntries(result.columns.map((column, i) => [column, row[i]])) as T);
}

export async function rows<T = Record<string, unknown>>(db: WalletDb, sql: string, args: (string | bigint | null)[] = []) {
  return plainRows<T>(await db.execute({ sql, args }));
}

export async function snapshot(db: WalletDb) {
  return {
    accounts: await rows(db, 'SELECT * FROM accounts ORDER BY id'),
    transfers: await rows(db, 'SELECT * FROM transfers ORDER BY id'),
    ledger: await rows(db, 'SELECT * FROM ledger_entries ORDER BY id'),
    keys: await rows(db, 'SELECT * FROM idempotency_keys ORDER BY key, endpoint'),
  };
}

export async function expectAudit(wallet: Wallet, totalPaise: number) {
  const response = await wallet.api.get('/audit').expect(200);
  const audit: AuditResponse = response.body;
  expect(audit).toEqual({
    total_balance_paise: String(totalPaise),
    total_deposited_paise: String(totalPaise),
    transfer_ledger_sum_paise: '0',
    transfer_ledger_mismatch_count: 0,
    account_balance_mismatch_count: 0,
    negative_balance_count: 0,
    ok: true,
  });
  const balances = await rows<{ balance: number; ledger_balance: number }>(wallet.db, `
    SELECT a.balance_paise AS balance, COALESCE(SUM(l.delta_paise), 0) AS ledger_balance
    FROM accounts a
    LEFT JOIN ledger_entries l ON l.account_id = a.id
    GROUP BY a.id
  `);
  expect(balances.length).toBeGreaterThan(0);
  for (const row of balances) {
    expect(row.balance).toBe(row.ledger_balance);
    expect(row.balance).toBeGreaterThanOrEqual(0);
  }
}

export async function listen(wallet: Wallet) {
  const server = wallet.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    async transfer(body: TransferRequest, idempotencyKey = key()) {
      const response = await fetch(`http://127.0.0.1:${port}/transfers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, Authorization: bearer(body.from),
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
