import { beforeEach, describe, expect, it } from 'vitest';
import type { TransactionResponse, TransferResponse } from '../src/contracts.ts';
import {
  account, balance, bearer, createWallet, deposit, expectError, key, snapshot, transfer, TRANSFER_CREATED,
} from './support.ts';

const MAX_BALANCE: typeof import('../src/contracts.ts').MAX_BALANCE = 1_000_000_000;
const MAX_AMOUNT: typeof import('../src/contracts.ts').MAX_AMOUNT = 100_000_000;
const reference = /^TXN-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

let wallet: Awaited<ReturnType<typeof createWallet>>;
beforeEach(async () => {
  wallet = await createWallet();
});

describe('wallet transfers', () => {
  it('moves ₹200 from a ₹500 account and returns a transaction reference', async () => {
    const { api } = wallet;
    const a = await account(api, { name: 'Alice' });
    const b = await account(api);
    await deposit(api, a.id, 50_000);

    const response = await transfer(api, { from: a.id, to: b.id, amount: 20_000 }).expect(TRANSFER_CREATED);
    const result: TransferResponse = response.body;
    expect(result).toEqual({ from_balance: 30_000, to_balance: 20_000, transaction_id: expect.stringMatching(reference) });
    expect(await balance(api, a.id)).toBe(30_000);
    expect(await balance(api, b.id)).toBe(20_000);
  });

  it('refuses a ₹200 transfer from a ₹100 account and changes no state', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 10_000);
    const before = await snapshot(db);

    const response = await transfer(api, { from: a.id, to: b.id, amount: 20_000 }).expect(422);
    expectError(response.body, 'insufficient_funds');
    expect(await balance(api, a.id)).toBe(10_000);
    expect(await balance(api, b.id)).toBe(0);
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('request validation', () => {
  it.each(['"100"', '100.5', '1e3', '-1', '0', 'NaN', 'true', '1152921504606846976'])(
    'rejects the raw amount token %s for both money endpoints',
    async amount => {
      const { api, db } = wallet;
      const a = await account(api);
      const b = await account(api);
      await deposit(api, a.id, 50_000);
      const before = await snapshot(db);

      const depositError = await api.post(`/accounts/${a.id}/deposit`)
        .set('Authorization', bearer(a.id)).set('Idempotency-Key', key()).type('json').send(`{"amount":${amount}}`).expect(400);
      const transferError = await api.post('/transfers')
        .set('Authorization', bearer(a.id)).set('Idempotency-Key', key()).type('json')
        .send(`{"from":${a.id},"to":${b.id},"amount":${amount}}`).expect(400);
      expectError(depositError.body, 'validation_error');
      expectError(transferError.body, 'validation_error');
      expect(await snapshot(db)).toEqual(before);
    },
  );

  it('rejects self-transfers and unknown accounts without writes', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const before = await snapshot(db);
    const missing = a.id + 1;

    expectError((await transfer(api, { from: a.id, to: a.id, amount: 1 }).expect(400)).body, 'validation_error');
    expectError((await transfer(api, { from: a.id, to: missing, amount: 1 }).expect(404)).body, 'not_found');
    // With auth, a valid token acting for a nonexistent sender is 403, not 404 (plan: 403 before 404).
    expectError((await transfer(api, { from: missing, to: a.id, amount: 1 }, key(), bearer(a.id)).expect(403)).body, 'forbidden');
    expect(await snapshot(db)).toEqual(before);
  });

  it.each([undefined, 'short', 'invalid!key', 'x'.repeat(65)])(
    'rejects missing or invalid Idempotency-Key %s on both money endpoints',
    async idempotencyKey => {
      const { api, db } = wallet;
      const a = await account(api);
      const b = await account(api);
      await deposit(api, a.id, 1);
      const before = await snapshot(db);
      const requests = [
        api.post(`/accounts/${a.id}/deposit`).send({ amount: 1 }),
        api.post('/transfers').send({ from: a.id, to: b.id, amount: 1 }),
      ];
      for (const request of requests) {
        request.set('Authorization', bearer(a.id));
        if (idempotencyKey !== undefined) request.set('Idempotency-Key', idempotencyKey);
        expectError((await request.expect(400)).body, 'validation_error');
      }
      expect(await snapshot(db)).toEqual(before);
    },
  );

  it('rejects malformed and oversized JSON and continues serving requests', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const path = `/accounts/${a.id}/deposit`;
    const before = await snapshot(db);
    const bad = await api.post(path).set('Authorization', bearer(a.id)).set('Idempotency-Key', key()).type('json').send('{"amount":').expect(400);
    expectError(bad.body, 'validation_error');

    // The padded request would be valid JSON with a valid amount if the parser limit were ignored.
    const oversized = await api.post(path).set('Authorization', bearer(a.id)).set('Idempotency-Key', key()).type('json')
      .send(`{"amount":1${' '.repeat(11_000)}}`).expect(400);
    expectError(oversized.body, 'payload_too_large');
    expect(await snapshot(db)).toEqual(before);
    expect((await deposit(api, a.id, 1)).balance).toBe(1);
  });

  it('refuses a deposit and a transfer credit above MAX_BALANCE without partial writes', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    for (let deposited = 0; deposited < MAX_BALANCE; deposited += MAX_AMOUNT) {
      await deposit(api, b.id, MAX_AMOUNT);
    }
    await deposit(api, a.id, 1);
    expect(await balance(api, b.id)).toBe(MAX_BALANCE);
    const before = await snapshot(db);

    const depositError = await api.post(`/accounts/${b.id}/deposit`)
      .set('Authorization', bearer(b.id)).set('Idempotency-Key', key())
      .send({ amount: 1 }).expect(422);
    expectError(depositError.body, 'balance_limit');
    const creditError = await transfer(api, { from: a.id, to: b.id, amount: 1 }).expect(422);
    expectError(creditError.body, 'balance_limit');
    expect(await snapshot(db)).toEqual(before);
  });
});

describe('idempotency and transaction references', () => {
  it('replays the original transfer after subsequent balance changes', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    await deposit(api, a.id, 500);
    const body = { from: a.id, to: b.id, amount: 200 };
    const idempotencyKey = key();
    const first = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);
    await deposit(api, a.id, 20);
    const beforeReplay = await snapshot(db);

    const replay = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);
    expect(replay.body).toEqual(first.body);
    expect(replay.body.transaction_id).toMatch(reference);
    expect(await balance(api, a.id)).toBe(320);
    expect(await balance(api, b.id)).toBe(200);
    expect(await snapshot(db)).toEqual(beforeReplay);
  });

  it('replays an identical deposit and credits it once', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const idempotencyKey = key();
    const original = await deposit(api, a.id, 500, idempotencyKey);
    const afterDeposit = await snapshot(db);

    expect(await deposit(api, a.id, 500, idempotencyKey)).toEqual(original);
    expect(original.transaction_id).toMatch(reference);
    expect(await balance(api, a.id)).toBe(500);
    expect(await snapshot(db)).toEqual(afterDeposit);
  });

  it('rejects a changed amount for a retained key on either endpoint', async () => {
    const { api, db } = wallet;
    const a = await account(api);
    const b = await account(api);
    const depositKey = key();
    const transferKey = key();
    await deposit(api, a.id, 500, depositKey);
    await transfer(api, { from: a.id, to: b.id, amount: 200 }, transferKey).expect(TRANSFER_CREATED);
    const before = await snapshot(db);

    const depositConflict = await api.post(`/accounts/${a.id}/deposit`)
      .set('Authorization', bearer(a.id)).set('Idempotency-Key', depositKey)
      .send({ amount: 501 }).expect(409);
    const transferConflict = await transfer(api, { from: a.id, to: b.id, amount: 201 }, transferKey).expect(409);
    expectError(depositConflict.body, 'idempotency_conflict');
    expectError(transferConflict.body, 'idempotency_conflict');
    expect(await snapshot(db)).toEqual(before);
  });

  it('scopes a key separately to deposits and transfers', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);
    const idempotencyKey = key();
    const added = await deposit(api, a.id, 500, idempotencyKey);
    const moved = await transfer(api, { from: a.id, to: b.id, amount: 200 }, idempotencyKey).expect(TRANSFER_CREATED);

    expect(moved.body.transaction_id).toMatch(reference);
    expect(moved.body.transaction_id).not.toBe(added.transaction_id);
    expect(await balance(api, a.id)).toBe(300);
    expect(await balance(api, b.id)).toBe(200);
  });

  it('returns details for real transfer and deposit references and 404 for an unknown valid reference', async () => {
    const { api } = wallet;
    const a = await account(api);
    const b = await account(api);
    const added = await deposit(api, a.id, 500);
    const moved = await transfer(api, { from: a.id, to: b.id, amount: 200 }).expect(TRANSFER_CREATED);

    const found: TransactionResponse = (await api.get(`/transfers/${moved.body.transaction_id}`).expect(200)).body;
    expect(found).toEqual({
      transaction_id: moved.body.transaction_id, type: 'TRANSFER', from_id: a.id, to_id: b.id,
      amount_paise: 200, created_at: expect.any(String),
    });
    const foundDeposit: TransactionResponse = (await api.get(`/transfers/${added.transaction_id}`).expect(200)).body;
    expect(foundDeposit).toEqual({
      transaction_id: added.transaction_id, type: 'DEPOSIT', from_id: null, to_id: a.id,
      amount_paise: 500, created_at: expect.any(String),
    });
    const absent = await api.get(`/transfers/TXN-${'0'.repeat(26)}`).expect(404);
    expectError(absent.body, 'not_found');
  });
});
