import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IdempotencyRecord, Repository, TransactionId } from '../../contracts.ts';
import { openDb } from '../../db.ts';
import { createRepository } from '../index.ts';

const timestamp = '2026-01-01T00:00:00.000Z';

describe('wallet repository', () => {
  let db: ReturnType<typeof openDb>;
  let repository: Repository;
  let sender: number;
  let recipient: number;

  beforeEach(() => {
    db = openDb(':memory:');
    repository = createRepository(db);
    sender = repository.createAccount('Sender', timestamp).id;
    recipient = repository.createAccount(null, timestamp).id;
  });

  afterEach(() => db.close());

  function deposit(amount: number, transactionId: TransactionId = 'TXN-DEPOSIT') {
    repository.runInTransaction(() => {
      repository.insertTransfer({
        transaction_id: transactionId, type: 'DEPOSIT', from_id: null,
        to_id: sender, amount_paise: amount, created_at: timestamp,
      });
      expect(repository.applyMovement(sender, amount, transactionId)).toBe(true);
    });
  }

  function recordTransfer(amount: number) {
    repository.insertTransfer({
      transaction_id: 'TXN-TRANSFER', type: 'TRANSFER', from_id: sender,
      to_id: recipient, amount_paise: amount, created_at: timestamp,
    });
  }

  it('creates accounts and returns records by ID', () => {
    expect(repository.getAccount(sender)).toEqual({
      id: sender, name: 'Sender', balance_paise: 0, created_at: timestamp,
    });
    expect(repository.getAccount(recipient)?.name).toBeNull();
    expect(repository.getAccount(recipient + 1)).toBeUndefined();
  });

  it('updates both balances and writes the signed ledger legs with the transaction timestamp', () => {
    deposit(100);
    expect(repository.runInTransaction(() => {
      recordTransfer(40);
      expect(repository.applyMovement(sender, -40, 'TXN-TRANSFER')).toBe(true);
      expect(repository.applyMovement(recipient, 40, 'TXN-TRANSFER')).toBe(true);
      return 'committed';
    })).toBe('committed');

    expect(repository.getAccount(sender)?.balance_paise).toBe(60);
    expect(repository.getAccount(recipient)?.balance_paise).toBe(40);
    expect(repository.getTransfer('TXN-TRANSFER')).toEqual({
      id: expect.any(Number), transaction_id: 'TXN-TRANSFER', type: 'TRANSFER',
      from_id: sender, to_id: recipient, amount_paise: 40, created_at: timestamp,
    });
    expect(repository.getTransfer('TXN-NOTFOUND')).toBeUndefined();
    expect(db.prepare(`
      SELECT account_id, delta_paise, created_at FROM ledger_entries
      WHERE transaction_id = ? ORDER BY account_id
    `).all('TXN-TRANSFER')).toEqual([
      { account_id: sender, delta_paise: -40, created_at: timestamp },
      { account_id: recipient, delta_paise: 40, created_at: timestamp },
    ]);
    expect(repository.auditSnapshot()).toEqual({
      total_balance_paise: '100',
      total_deposited_paise: '100',
      transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 0,
      account_balance_mismatch_count: 0,
      negative_balance_count: 0,
    });
  });

  it('refuses insufficient funds and credit above the cap without ledger writes', () => {
    for (let index = 0; index < 10; index++) deposit(100_000_000, `TXN-DEPOSIT-${index}`);
    expect(repository.getAccount(sender)?.balance_paise).toBe(1_000_000_000);
    repository.runInTransaction(() => {
      recordTransfer(1);
      expect(repository.applyMovement(sender, 1, 'TXN-TRANSFER')).toBe(false);
      expect(repository.applyMovement(recipient, -1, 'TXN-TRANSFER')).toBe(false);
    });
    expect(repository.getAccount(sender)?.balance_paise).toBe(1_000_000_000);
    expect(repository.getAccount(recipient)?.balance_paise).toBe(0);
    expect(db.prepare('SELECT id FROM ledger_entries WHERE transaction_id = ?').all('TXN-TRANSFER')).toEqual([]);
  });

  it('rolls back all writes on a synchronous failure and rejects a promise callback', () => {
    const key: IdempotencyRecord = {
      key: 'retry-key', endpoint: 'POST /transfers', fingerprint: 'hash',
      response_json: '{}', created_at: timestamp,
    };

    deposit(100);
    expect(() => repository.runInTransaction(() => {
      recordTransfer(40);
      repository.saveIdempotency(key);
      expect(repository.applyMovement(sender, -40, 'TXN-TRANSFER')).toBe(true);
      throw new Error('simulated failure');
    })).toThrow('simulated failure');
    expect(() => repository.runInTransaction(() => {
      recordTransfer(40);
      return Promise.resolve();
    })).toThrow(TypeError);
    expect(repository.getAccount(sender)?.balance_paise).toBe(100);
    expect(repository.getTransfer('TXN-TRANSFER')).toBeUndefined();
    expect(repository.findIdempotency(key.key, key.endpoint)).toBeUndefined();
    expect(repository.auditSnapshot().account_balance_mismatch_count).toBe(0);
  });

  it('requires a transaction and rolls back a movement without a corresponding ledger entry', () => {
    expect(() => repository.applyMovement(sender, 1, 'TXN-MISSING')).toThrow('active transaction');
    expect(() => repository.runInTransaction(() => {
      repository.applyMovement(sender, 1, 'TXN-MISSING');
    })).toThrow('recorded transaction');
    expect(repository.getAccount(sender)?.balance_paise).toBe(0);
    expect(repository.auditSnapshot().account_balance_mismatch_count).toBe(0);
  });

  it('stores and finds idempotency responses by endpoint and prevents replacement', () => {
    const transferKey: IdempotencyRecord = {
      key: 'retry-key', endpoint: 'POST /transfers', fingerprint: 'transfer-hash',
      response_json: '{"status":201}', created_at: timestamp,
    };
    const depositKey: IdempotencyRecord = {
      ...transferKey, endpoint: `POST /accounts/${sender}/deposit`, fingerprint: 'deposit-hash',
    };
    repository.runInTransaction(() => {
      repository.saveIdempotency(transferKey);
      repository.saveIdempotency(depositKey);
    });
    expect(repository.findIdempotency(transferKey.key, transferKey.endpoint)).toEqual(transferKey);
    expect(repository.findIdempotency(depositKey.key, depositKey.endpoint)).toEqual(depositKey);
    expect(() => repository.runInTransaction(() => repository.saveIdempotency({
      ...transferKey, fingerprint: 'different',
    }))).toThrow(/UNIQUE/);
    expect(repository.findIdempotency(transferKey.key, transferKey.endpoint)).toEqual(transferKey);
  });

  it('flags incorrect ledger legs even when their sum is zero', () => {
    deposit(100);
    repository.runInTransaction(() => {
      recordTransfer(40);
      repository.applyMovement(sender, -40, 'TXN-TRANSFER');
      repository.applyMovement(recipient, 40, 'TXN-TRANSFER');
    });
    db.prepare('UPDATE ledger_entries SET delta_paise = delta_paise / 2 WHERE transaction_id = ?')
      .run('TXN-TRANSFER');
    expect(repository.auditSnapshot()).toMatchObject({
      total_balance_paise: '100',
      total_deposited_paise: '100',
      transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 1,
      account_balance_mismatch_count: 2,
    });
  });
});
