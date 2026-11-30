import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import supertest from 'supertest';
import { afterEach, expect } from 'vitest';
import type {
  AccountResponse, AppOptions, AuditResponse, CreateAccountRequest, DepositRequest, DepositResponse,
  ErrorCode, TransferRequest,
} from '../src/contracts.ts';

type Contract = typeof import('../src/contracts.ts');
type WalletDb = ReturnType<Contract['openDatabase']>;
const connections = new Set<WalletDb>();
export const TRANSFER_CREATED = 201;

afterEach(() => {
  for (const db of connections) {
    if (db.open) db.close();
  }
  connections.clear();
});

export async function createWallet(options?: AppOptions, path = ':memory:') {
  // Load implementations at runtime so the tests type-check before the builder branches merge.
  const dbModulePath = '../src/db.ts';
  const appModulePath = '../src/app.ts';
  const { openDatabase } = await import(/* @vite-ignore */ dbModulePath) as Pick<Contract, 'openDatabase'>;
  const { createApp } = await import(/* @vite-ignore */ appModulePath) as Pick<Contract, 'createApp'>;
  const db = openDatabase(path);
  connections.add(db);
  const app = createApp(db, options);
  return { db, app, api: supertest(app) };
}

type Wallet = Awaited<ReturnType<typeof createWallet>>;
type Api = Wallet['api'];

export function key() {
  return randomUUID();
}

export async function account(api: Api, body: CreateAccountRequest = {}): Promise<AccountResponse> {
  const response = await api.post('/accounts').send(body).expect(201);
  expect(response.body.balance).toBe(0);
  return response.body;
}

export async function deposit(api: Api, id: number, amount: number, idempotencyKey = key()): Promise<DepositResponse> {
  const body: DepositRequest = { amount };
  const response = await api.post(`/accounts/${id}/deposit`)
    .set('Idempotency-Key', idempotencyKey).send(body).expect(200);
  return response.body;
}

export function transfer(api: Api, body: TransferRequest, idempotencyKey = key()) {
  return api.post('/transfers').set('Idempotency-Key', idempotencyKey).send(body);
}

export async function balance(api: Api, id: number): Promise<number> {
  const response = await api.get(`/accounts/${id}`).expect(200);
  return (response.body as AccountResponse).balance;
}

export function expectError(body: unknown, error: ErrorCode) {
  expect(body).toEqual({ error, message: expect.any(String) });
}

export function snapshot(db: WalletDb) {
  return {
    accounts: db.prepare('SELECT * FROM accounts ORDER BY id').all(),
    transfers: db.prepare('SELECT * FROM transfers ORDER BY id').all(),
    ledger: db.prepare('SELECT * FROM ledger_entries ORDER BY id').all(),
    keys: db.prepare('SELECT * FROM idempotency_keys ORDER BY key, endpoint').all(),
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
  const rows = wallet.db.prepare(`
    SELECT a.balance_paise AS balance, COALESCE(SUM(l.delta_paise), 0) AS ledger_balance
    FROM accounts a
    LEFT JOIN ledger_entries l ON l.account_id = a.id
    GROUP BY a.id
  `).all() as { balance: number; ledger_balance: number }[];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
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
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
