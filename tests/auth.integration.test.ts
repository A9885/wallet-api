import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import type { Test } from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  AccountResponse, AuditResponse, CreateAccountResponse, ListAccountsResponse, PublicAccountResponse,
} from '../src/contracts.ts';
import {
  account, balance, bearer, createWallet, deposit, expectAudit, expectError, key, rows, snapshot, tempDir, tokenOf,
  transfer, TRANSFER_CREATED,
} from './support.ts';
import { openDatabase } from '../src/db.ts';

type Wallet = Awaited<ReturnType<typeof createWallet>>;
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const base64url = /^[A-Za-z0-9_-]{43}$/;
const UNKNOWN_TOKEN = 'A'.repeat(43);

let wallet: Wallet;
beforeEach(async () => {
  wallet = await createWallet();
});

// Every protected request, for the account `owner` (and `other` as the transfer recipient).
function protectedRoutes(api: Wallet['api'], other: number): [string, (owner: number, authorization?: string) => Test][] {
  const withAuth = (request: Test, authorization?: string) => {
    if (authorization !== undefined) request.set('Authorization', authorization);
    return request;
  };
  return [
    ['POST /accounts/:id/deposit', (owner, authorization) => withAuth(
      api.post(`/accounts/${owner}/deposit`).set('Idempotency-Key', key()).send({ amount: 1 }), authorization)],
    ['POST /transfers', (owner, authorization) => withAuth(
      api.post('/transfers').set('Idempotency-Key', key()).send({ from: owner, to: other, amount: 1 }), authorization)],
    ['GET /accounts/:id', (owner, authorization) => withAuth(api.get(`/accounts/${owner}`), authorization)],
    ['GET /accounts/:id/transfers', (owner, authorization) => withAuth(api.get(`/accounts/${owner}/transfers`), authorization)],
  ];
}

function expectUnauthorized(response: { status: number; headers: Record<string, unknown>; body: unknown }) {
  expect(response.status).toBe(401);
  expect(response.headers['www-authenticate']).toBe('Bearer');
  expectError(response.body, 'unauthorized');
}

describe('account creation', () => {
  it('returns 201 {account, token} with a 43-character base64url token, and distinct tokens per account', async () => {
    const first = await wallet.api.post('/accounts').send({ name: 'Alice' }).expect(201);
    const second = await wallet.api.post('/accounts').expect(201);
    const a: CreateAccountResponse = first.body;
    const b: CreateAccountResponse = second.body;

    expect(Object.keys(first.body).sort()).toEqual(['account', 'token']);
    expect(a.account).toEqual({ id: expect.any(Number), name: 'Alice', balance: 0, created_at: expect.any(String) });
    expect(b.account).toEqual({ id: expect.any(Number), name: null, balance: 0, created_at: expect.any(String) });
    expect(a.token).toMatch(base64url);
    expect(b.token).toMatch(base64url);
    expect(a.token).not.toBe(b.token);
  });

  it('stores only the SHA-256 hex hash of the token', async () => {
    const a = await account(wallet.api, { name: 'Alice' });
    const b = await account(wallet.api);
    const stored = await rows(wallet.db, 'SELECT id, token_hash FROM accounts ORDER BY id');
    expect(stored).toEqual([
      { id: a.id, token_hash: sha256(a.token) },
      { id: b.id, token_hash: sha256(b.token) },
    ]);
    expect(JSON.stringify(await snapshot(wallet.db))).not.toContain(a.token);
    expect(JSON.stringify(await snapshot(wallet.db))).not.toContain(b.token);
  });

  it('rejects malformed JSON on POST /accounts with 400 and creates nothing', async () => {
    const response = await wallet.api.post('/accounts').type('json').send('{"name":').expect(400);
    expectError(response.body, 'validation_error');
    expect((await snapshot(wallet.db)).accounts).toEqual([]);
  });
});

describe('the token is never returned again', () => {
  it('appears in no response, error body, or stored row after full activity', async () => {
    const { api, db } = wallet;
    const a = await account(api, { name: 'Alice' });
    const b = await account(api);
    const tokens = [a.token, b.token];
    const bodies: string[] = [];
    const record = <T extends { text: string }>(response: T): T => { bodies.push(response.text); return response; };

    const added = record(await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).send({ amount: 5_000 }).expect(200));
    const moved = record(await transfer(api, { from: a.id, to: b.id, amount: 1_000 }).expect(TRANSFER_CREATED));
    record(await api.get('/accounts').expect(200));
    record(await api.get('/accounts').set('Authorization', bearer(a.id)).expect(200));
    record(await api.get(`/accounts/${a.id}`).set('Authorization', bearer(a.id)).expect(200));
    record(await api.get(`/accounts/${a.id}/transfers`).set('Authorization', bearer(a.id)).expect(200));
    record(await api.get(`/accounts/${b.id}/transfers`).set('Authorization', bearer(b.id)).expect(200));
    record(await api.get(`/transfers/${moved.body.transaction_id}`).expect(200));
    record(await api.get(`/transfers/${added.body.transaction_id}`).expect(200));
    record(await api.get('/audit').expect(200));
    // Error bodies, including ones triggered by presenting a real token.
    record(await api.get(`/accounts/${a.id}`).set('Authorization', bearer(b.id)).expect(403));
    record(await api.get(`/accounts/${a.id}`).set('Authorization', `Basic ${a.token}`).expect(401));
    record(await api.get(`/accounts/${a.id}`).set('Authorization', `Bearer ${a.token}x`).expect(401));
    record(await api.get(`/accounts/${a.id}`).set('Authorization', `Bearer ${UNKNOWN_TOKEN}`).expect(401));
    record(await transfer(api, { from: a.id, to: b.id, amount: 1_000_000 }).expect(422));
    record(await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id)).type('json')
      .set('Idempotency-Key', key()).send('{"amount":').expect(400));

    for (const text of bodies) for (const token of tokens) expect(text).not.toContain(token);
    expect(bodies.join('')).not.toContain(UNKNOWN_TOKEN);
    const stored = JSON.stringify(await snapshot(db));
    for (const token of tokens) expect(stored).not.toContain(token);
    for (const row of await rows<{ response_json: string }>(db, 'SELECT response_json FROM idempotency_keys')) {
      expect(row.response_json).not.toMatch(/token/i);
    }
  });
});

describe('401 on every protected route', () => {
  const causes: [string, (a: number) => string | undefined][] = [
    ['no Authorization header', () => undefined],
    ['wrong scheme', id => `Basic ${tokenOf(id)}`],
    ['no scheme', id => tokenOf(id)],
    ['Bearer with no token', () => 'Bearer '],
    ['a token that is too short', () => 'Bearer abc'],
    ['a token with illegal characters', () => `Bearer ${'!'.repeat(43)}`],
    ['a 44-character token', id => `Bearer ${tokenOf(id)}A`],
    ['a well-formed token no account holds', () => `Bearer ${UNKNOWN_TOKEN}`],
  ];

  it.each(causes)('returns 401 with the same message and changes nothing: %s', async (_name, header) => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 1_000);
    const before = await snapshot(db);
    const messages = new Set<string>();

    for (const [, call] of protectedRoutes(api, b.id)) {
      const response = await call(a.id, header(a.id));
      expectUnauthorized(response);
      messages.add(response.body.message);
    }
    expect(messages.size).toBe(1);
    expect(await snapshot(db)).toEqual(before);
  });

  it('returns 401 for a missing or bad token even when the ID, key or body would also be invalid', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const before = await snapshot(db);
    for (const header of [undefined, `Bearer ${UNKNOWN_TOKEN}`]) {
      const set = (request: Test) => header === undefined ? request : request.set('Authorization', header);
      expectUnauthorized(await set(api.post('/accounts/abc/deposit').send({ amount: -1 })));
      expectUnauthorized(await set(api.post(`/accounts/${a.id}/deposit`).send({ amount: 'x' })));
      expectUnauthorized(await set(api.post('/transfers').send({ from: 'x' })));
      expectUnauthorized(await set(api.get('/accounts/abc')));
      expectUnauthorized(await set(api.get('/accounts/abc/transfers')));
      expectUnauthorized(await set(api.get(`/accounts/${a.id + 99}`)));
    }
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('403 for another account\'s token', () => {
  it('rejects every protected route, changes nothing, and uses the forbidden body', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 1_000);
    const before = await snapshot(db);

    // b's token acts on a's account; for the transfer, a is the sender.
    for (const [, call] of protectedRoutes(api, b.id)) {
      const response = await call(a.id, bearer(b.id));
      expect(response.status).toBe(403);
      expect(response.headers['www-authenticate']).toBeUndefined();
      expectError(response.body, 'forbidden');
    }
    expect(await snapshot(db)).toEqual(before);
  });

  it('returns 403, not 404, for a valid token acting on a nonexistent account ID', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    const missing = Math.max(a.id, b.id) + 100;
    const before = await snapshot(db);

    for (const [, call] of protectedRoutes(api, b.id)) {
      const response = await call(missing, bearer(a.id));
      expect(response.status).toBe(403);
      expectError(response.body, 'forbidden');
    }
    expect(await snapshot(db)).toEqual(before);
  });

  it('checks the path ID (400) before ownership, and the body and key (400) before ownership on transfers', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);

    expectError((await api.get('/accounts/abc').set('Authorization', bearer(a.id)).expect(400)).body, 'validation_error');
    expectError((await api.get('/accounts/abc/transfers').set('Authorization', bearer(a.id)).expect(400)).body, 'validation_error');
    expectError((await api.post('/accounts/abc/deposit').set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).send({ amount: 1 }).expect(400)).body, 'validation_error');
    // Path routes reach the ownership check before the body or key is examined.
    expectError((await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(b.id))
      .send({ amount: -5 }).expect(403)).body, 'forbidden');
    // A transfer needs `from` from the body, so an invalid body or key is a 400 even with another account's token.
    expectError((await api.post('/transfers').set('Authorization', bearer(b.id))
      .send({ from: a.id, to: b.id, amount: 1 }).expect(400)).body, 'validation_error');
    expectError((await api.post('/transfers').set('Authorization', bearer(b.id))
      .set('Idempotency-Key', key()).send({ from: a.id, to: b.id, amount: -1 }).expect(400)).body, 'validation_error');
  });
});

describe('owner success paths', () => {
  it('lets each owner deposit, transfer, read the account and read the history', async () => {
    const { api } = wallet;
    const a = await account(api, { name: 'Alice' });
    const b = await account(api, { name: 'Bob' });

    const added = await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).send({ amount: 1_000 }).expect(200);
    expect(added.body).toEqual({ id: a.id, balance: 1_000, transaction_id: expect.stringMatching(/^TXN-/) });

    const moved = await api.post('/transfers').set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).send({ from: a.id, to: b.id, amount: 300 }).expect(TRANSFER_CREATED);
    expect(moved.body).toEqual({ from_balance: 700, to_balance: 300, transaction_id: expect.stringMatching(/^TXN-/) });

    const own: AccountResponse = (await api.get(`/accounts/${a.id}`).set('Authorization', bearer(a.id)).expect(200)).body;
    expect(own).toEqual({ id: a.id, name: 'Alice', balance: 700, created_at: expect.any(String) });
    const history = (await api.get(`/accounts/${a.id}/transfers`).set('Authorization', bearer(a.id)).expect(200)).body;
    expect(history.map((entry: { direction: string }) => entry.direction).sort()).toEqual(['deposit', 'sent']);
    const received = (await api.get(`/accounts/${b.id}/transfers`).set('Authorization', bearer(b.id)).expect(200)).body;
    expect(received).toEqual([expect.objectContaining({ direction: 'received', amount: 300 })]);
    expect(await balance(api, b.id)).toBe(300);
  });

  it('refuses a transfer authorised with the recipient\'s token', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 1_000);
    const before = await snapshot(db);

    const response = await transfer(api, { from: a.id, to: b.id, amount: 100 }, key(), bearer(b.id)).expect(403);
    expectError(response.body, 'forbidden');
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('GET /accounts', () => {
  it('lists only {id, name} without a token, with no balance key at all', async () => {
    const { api } = wallet;
    const a = await account(api, { name: 'Alice' });
    const b = await account(api);
    await deposit(api, a.id, 500);

    const list: ListAccountsResponse = (await api.get('/accounts').expect(200)).body;
    expect(list).toEqual([{ id: a.id, name: 'Alice' }, { id: b.id, name: null }]);
    for (const entry of list) expect(Object.keys(entry).sort()).toEqual(['id', 'name']);
  });

  it('shows the balance only on the caller\'s own entry when authenticated', async () => {
    const { api } = wallet;
    const a = await account(api, { name: 'Alice' });
    const b = await account(api, { name: 'Bob' });
    await deposit(api, a.id, 500);
    await deposit(api, b.id, 700);

    const asA: ListAccountsResponse = (await api.get('/accounts').set('Authorization', bearer(a.id)).expect(200)).body;
    expect(asA).toEqual([
      { id: a.id, name: 'Alice', balance: 500, created_at: expect.any(String) },
      { id: b.id, name: 'Bob' },
    ]);
    expect(Object.keys(asA[1] as PublicAccountResponse).sort()).toEqual(['id', 'name']);
    const asB: ListAccountsResponse = (await api.get('/accounts').set('Authorization', bearer(b.id)).expect(200)).body;
    expect(asB).toEqual([
      { id: a.id, name: 'Alice' },
      { id: b.id, name: 'Bob', balance: 700, created_at: expect.any(String) },
    ]);
  });

  it.each([`Bearer ${UNKNOWN_TOKEN}`, 'Bearer abc', 'Basic abc', 'garbage'])(
    'returns 401 for the bad Authorization header %s',
    async header => {
      await account(wallet.api);
      expectUnauthorized(await wallet.api.get('/accounts').set('Authorization', header));
    },
  );
});

describe('open routes', () => {
  it('serves GET /transfers/:ref and GET /audit without a token', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 500);
    const moved = await transfer(api, { from: a.id, to: b.id, amount: 200 }).expect(TRANSFER_CREATED);

    const found = await api.get(`/transfers/${moved.body.transaction_id}`).expect(200);
    expect(found.body).toEqual({
      transaction_id: moved.body.transaction_id, type: 'TRANSFER', from_id: a.id, to_id: b.id,
      amount_paise: 200, created_at: expect.any(String),
    });
    const audit: AuditResponse = (await api.get('/audit').expect(200)).body;
    expect(audit.ok).toBe(true);
  });

  it('keeps GET /audit ok:true after deposits, transfers, replays and refusals with auth', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);
    const depositKey = key();
    await deposit(api, a.id, 5_000, depositKey);
    await deposit(api, a.id, 5_000, depositKey);
    await transfer(api, { from: a.id, to: b.id, amount: 2_000 }).expect(TRANSFER_CREATED);
    await transfer(api, { from: a.id, to: b.id, amount: 99_999 }).expect(422);
    await transfer(api, { from: a.id, to: b.id, amount: 1 }, key(), bearer(b.id)).expect(403);
    await api.get(`/accounts/${a.id}`).expect(401);
    await expectAudit(wallet, 5_000);
  });
});

describe('idempotency with auth', () => {
  it('replays a deposit with the owner\'s token and moves money once', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const idempotencyKey = key();
    const send = () => api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id))
      .set('Idempotency-Key', idempotencyKey).send({ amount: 500 });
    const first = await send().expect(200);
    const afterFirst = await snapshot(db);

    const replay = await send().expect(200);
    expect(replay.body).toEqual(first.body);
    expect(await snapshot(db)).toEqual(afterFirst);
    expect(await balance(api, a.id)).toBe(500);
  });

  it('replays a transfer with the owner\'s token and moves money once', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 1_000);
    const idempotencyKey = key();
    const body = { from: a.id, to: b.id, amount: 400 };
    const first = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);
    const afterFirst = await snapshot(db);

    const replay = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);
    expect(replay.body).toEqual(first.body);
    expect(await snapshot(db)).toEqual(afterFirst);
    expect(await balance(api, a.id)).toBe(600);
    expect(await balance(api, b.id)).toBe(400);
  });

  it('returns 409 for the owner who reuses a key with a different body', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    const depositKey = key();
    const transferKey = key();
    await deposit(api, a.id, 1_000, depositKey);
    await transfer(api, { from: a.id, to: b.id, amount: 100 }, transferKey).expect(TRANSFER_CREATED);
    const before = await snapshot(db);

    const depositConflict = await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id))
      .set('Idempotency-Key', depositKey).send({ amount: 1_001 }).expect(409);
    const transferConflict = await transfer(api, { from: a.id, to: b.id, amount: 101 }, transferKey).expect(409);
    expectError(depositConflict.body, 'idempotency_conflict');
    expectError(transferConflict.body, 'idempotency_conflict');
    expect(await snapshot(db)).toEqual(before);
  });

  it('refuses a replay with another account\'s token (403) or no token (401) and moves nothing', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    const depositKey = key();
    const transferKey = key();
    await deposit(api, a.id, 1_000, depositKey);
    const body = { from: a.id, to: b.id, amount: 400 };
    await transfer(api, body, transferKey).expect(TRANSFER_CREATED);
    const before = await snapshot(db);

    const replayDeposit = (authorization?: string) => {
      const request = api.post(`/accounts/${a.id}/deposit`).set('Idempotency-Key', depositKey).send({ amount: 1_000 });
      return authorization === undefined ? request : request.set('Authorization', authorization);
    };
    expectError((await replayDeposit(bearer(b.id)).expect(403)).body, 'forbidden');
    expectUnauthorized(await replayDeposit());
    expectError((await transfer(api, body, transferKey, bearer(b.id)).expect(403)).body, 'forbidden');
    expectUnauthorized(await api.post('/transfers').set('Idempotency-Key', transferKey).send(body));

    expect(await snapshot(db)).toEqual(before);
    expect(await balance(api, a.id)).toBe(600);
    expect(await balance(api, b.id)).toBe(400);
  });

  it('keeps a deposit key scoped to its account, each owner using their own token', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);
    const shared = key();

    const first = await deposit(api, a.id, 500, shared);
    const second = await deposit(api, b.id, 500, shared);
    expect(second.transaction_id).not.toBe(first.transaction_id);
    expect(await balance(api, a.id)).toBe(500);
    expect(await balance(api, b.id)).toBe(500);
    // Each account's own scope still replays.
    expect(await deposit(api, b.id, 500, shared)).toEqual(second);
    expect(await balance(api, b.id)).toBe(500);
  });
});

describe('auth runs before the JSON parser', () => {
  const malformed = '{"amount":';

  it('returns 401 for no token plus malformed or oversized JSON on deposit and transfers', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const before = await snapshot(db);
    const oversized = `{"amount":1${' '.repeat(11_000)}}`;

    for (const body of [malformed, oversized]) {
      expectUnauthorized(await api.post(`/accounts/${a.id}/deposit`).set('Idempotency-Key', key()).type('json').send(body));
      expectUnauthorized(await api.post('/transfers').set('Idempotency-Key', key()).type('json').send(body));
      expectUnauthorized(await api.post('/transfers').set('Authorization', `Bearer ${UNKNOWN_TOKEN}`)
        .set('Idempotency-Key', key()).type('json').send(body));
    }
    expect(await snapshot(db)).toEqual(before);
  });

  it('returns 400 for a valid token plus malformed JSON on deposit and transfers', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const before = await snapshot(db);

    expectError((await api.post(`/accounts/${a.id}/deposit`).set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).type('json').send(malformed).expect(400)).body, 'validation_error');
    expectError((await api.post('/transfers').set('Authorization', bearer(a.id))
      .set('Idempotency-Key', key()).type('json').send('{"from":').expect(400)).body, 'validation_error');
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('schema version 1 databases', () => {
  it('are refused at startup with the unsupported-schema error, without modifying the file', async () => {
    const directory = tempDir('wallet-v1-');
    const path = join(directory, 'v1.sqlite');
    const old = createClient({ url: `file:${path}`, intMode: 'number' });
    try {
      await old.executeMultiple(`
        CREATE TABLE accounts (
          id INTEGER PRIMARY KEY, name TEXT,
          balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0 AND balance_paise <= 1000000000),
          created_at TEXT NOT NULL
        );
        INSERT INTO accounts (name, balance_paise, created_at) VALUES ('Old', 500, '2026-01-01T00:00:00.000Z');
        PRAGMA user_version = 1;
      `);
    } finally {
      old.close();
    }
    const bytes = readFileSync(path);
    const files = readdirSync(directory).sort();

    await expect(openDatabase({ url: `file:${path}` }, { initialize: true })).rejects.toThrow(`${path} has an unsupported schema`);

    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(readdirSync(directory).sort()).toEqual(files);
    const check = createClient({ url: `file:${path}`, intMode: 'number' });
    try {
      expect(await rows(check, 'PRAGMA user_version')).toEqual([{ user_version: 1 }]);
      expect(await rows(check, 'SELECT name, balance_paise FROM accounts')).toEqual([{ name: 'Old', balance_paise: 500 }]);
    } finally {
      check.close();
    }
  });
});
