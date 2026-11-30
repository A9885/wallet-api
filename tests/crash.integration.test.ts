import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TransactionId, TransferRequest, TransferResponse } from '../src/contracts.ts';
import {
  account, balance, createWallet, deposit, expectAudit, expectError, key, snapshot, transfer, TRANSFER_CREATED,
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
    const before = snapshot(db);

    const response = await transfer(api, { from, to, amount: 20_000 }, key()).expect(500);
    expectError(response.body, 'internal_error');
    expect(response.body.message).not.toContain('simulated crash');
    expect(crashedReference).toMatch(/^TXN-/);
    expect(await balance(api, from)).toBe(50_000);
    expect(await balance(api, to)).toBe(0);
    expect(snapshot(db)).toEqual(before);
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
    const committed = db.prepare('SELECT transaction_id FROM transfers WHERE type = ?')
      .get('TRANSFER') as { transaction_id: TransactionId };
    const afterCommit = snapshot(db);
    const retry = await transfer(api, body, idempotencyKey).expect(TRANSFER_CREATED);

    expect(retry.body.transaction_id).toBe(committed.transaction_id);
    expect(await balance(api, from)).toBe(30_000);
    expect(await balance(api, to)).toBe(20_000);
    expect(snapshot(db)).toEqual(afterCommit);
  });

  it('preserves balances, references, ledger, and idempotency keys on file reopen', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'wallet-restart-'));
    try {
      const path = join(directory, 'test.sqlite');
      const initial = await createWallet(undefined, path);
      const idempotencyKey = key();
      let committed: TransferResponse;
      let body: TransferRequest;
      let expected: ReturnType<typeof snapshot>;
      try {
        const { id: from } = await account(initial.api);
        const { id: to } = await account(initial.api);
        await deposit(initial.api, from, 50_000);
        body = { from, to, amount: 20_000 };
        committed = (await transfer(initial.api, body, idempotencyKey).expect(TRANSFER_CREATED)).body;
        expected = snapshot(initial.db);
      } finally {
        initial.db.close();
      }

      const restarted = await createWallet(undefined, path);
      try {
        expect(snapshot(restarted.db)).toEqual(expected);
        expect(await balance(restarted.api, body.from)).toBe(30_000);
        expect(await balance(restarted.api, body.to)).toBe(20_000);
        await restarted.api.get(`/transfers/${committed.transaction_id}`).expect(200);
        const replay = await transfer(restarted.api, body, idempotencyKey).expect(TRANSFER_CREATED);
        expect(replay.body).toEqual(committed);
        expect(snapshot(restarted.db)).toEqual(expected);
        await expectAudit(restarted, 50_000);
      } finally {
        restarted.db.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
