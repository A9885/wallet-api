import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TransactionId, TransferRequest, TransferResponse } from '../src/contracts.ts';
import {
  account, balance, bearer, createWallet, deposit, expectAudit, expectError, key, rows, snapshot, tempDir, transfer,
  TRANSFER_CREATED,
} from './support.ts';

describe('rollback, replay, and restart', () => {
  it('rolls back balances, transaction, ledger, and key when the hook throws after the debit', async () => {
    let crashedReference: TransactionId | undefined;
    const { api, db } = await createWallet({
      crashSimulationHook(event) {
        if (event.type === 'TRANSFER' && event.phase === 'after-first-movement') {
          crashedReference = event.transaction_id;
          throw new Error('simulated crash after debit');
        }
        return undefined;
      },
    });
    const { id: from } = await account(api);
    const { id: to } = await account(api);
    await deposit(api, from, 50_000);
    const before = await snapshot(db);

    const response = await transfer(api, { from, to, amount: 20_000 }, key()).expect(500);
    expectError(response.body, 'internal_error');
    expect(response.body.message).not.toContain('simulated crash');
    expect(crashedReference).toMatch(/^TXN-/);
    expect(await balance(api, from)).toBe(50_000);
    expect(await balance(api, to)).toBe(0);
    expect(await snapshot(db)).toEqual(before);
    await api.get(`/transfers/${crashedReference}`).expect(404);
  });

  it('replays the committed transfer once after the initial response is discarded', async () => {
    const { api, db } = await createWallet();
    const { id: from } = await account(api);
    const { id: to } = await account(api);
    await deposit(api, from, 50_000);
    const idempotencyKey = key();
    const body = { from, to, amount: 20_000 };

    await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);
    const [committed] = await rows<{ transaction_id: TransactionId }>(
      db, 'SELECT transaction_id FROM transfers WHERE type = ?', ['TRANSFER']);
    const afterCommit = await snapshot(db);
    const retry = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);

    expect(retry.body.transaction_id).toBe(committed.transaction_id);
    expect(await balance(api, from)).toBe(30_000);
    expect(await balance(api, to)).toBe(20_000);
    expect(await snapshot(db)).toEqual(afterCommit);
  });

  it('preserves balances, references, ledger, and idempotency keys on file reopen', async () => {
    const path = join(tempDir('wallet-restart-'), 'test.sqlite');
    const initial = await createWallet(undefined, path);
    const idempotencyKey = key();
    let committed: TransferResponse;
    let body: TransferRequest;
    let expected: Awaited<ReturnType<typeof snapshot>>;
    try {
      const { id: from } = await account(initial.api);
      const { id: to } = await account(initial.api);
      await deposit(initial.api, from, 50_000);
      body = { from, to, amount: 20_000 };
      committed = (await transfer(initial.api, body, idempotencyKey).expect(TRANSFER_CREATED)).body;
      expected = await snapshot(initial.db);
    } finally {
      initial.db.close();
    }

    const restarted = await createWallet(undefined, path);
    try {
      expect(await snapshot(restarted.db)).toEqual(expected);
      expect(await balance(restarted.api, body.from)).toBe(30_000);
      expect(await balance(restarted.api, body.to)).toBe(20_000);
      await restarted.api.get(`/transfers/${committed.transaction_id}`).expect(200);
      const replay = await transfer(restarted.api, body, idempotencyKey).expect(TRANSFER_CREATED);
      expect(replay.body).toEqual(committed);
      expect(await snapshot(restarted.db)).toEqual(expected);
      await expectAudit(restarted, 50_000);
    } finally {
      restarted.db.close();
    }
  });

  it('rolls back everything when an ASYNC hook rejects after the debit, then commits on a clean retry', async () => {
    let calls = 0;
    const wallet = await createWallet({
      async crashSimulationHook(event) {
        if (event.type === 'TRANSFER' && event.phase === 'after-first-movement' && calls++ === 0) {
          await new Promise(resolve => setTimeout(resolve, 5));
          throw new Error('simulated async crash after debit');
        }
      },
    });
    const { api, db } = wallet;
    const { id: from } = await account(api);
    const { id: to } = await account(api);
    await deposit(api, from, 50_000);
    const before = await snapshot(db);
    const idempotencyKey = key();

    const failed = await transfer(api, { from, to, amount: 20_000 }, idempotencyKey).expect(500);
    expectError(failed.body, 'internal_error');
    expect(failed.body.message).not.toContain('simulated');
    expect(await snapshot(db)).toEqual(before);

    // The key was rolled back with everything else, so the same key now runs once and commits.
    await transfer(api, { from, to, amount: 20_000 }, idempotencyKey).expect(TRANSFER_CREATED);
    expect(await balance(api, from)).toBe(30_000);
    expect(await balance(api, to)).toBe(20_000);
    await expectAudit(wallet, 50_000);
  });

  it('rolls back a deposit when the before-deposit-credit hook throws', async () => {
    const { api, db } = await createWallet({
      crashSimulationHook(event) {
        if (event.phase === 'before-deposit-credit') throw new Error('simulated crash before credit');
      },
    });
    const { id } = await account(api);
    const before = await snapshot(db);

    const response = await api.post(`/accounts/${id}/deposit`).set('Authorization', bearer(id))
      .set('Idempotency-Key', key()).send({ amount: 500 }).expect(500);
    expectError(response.body, 'internal_error');
    expect(await snapshot(db)).toEqual(before);
  });
});
