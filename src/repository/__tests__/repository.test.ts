import { beforeEach, describe, expect, it } from 'vitest';
import type { IdempotencyRecord, Repository, TransactionId, TransactionResponse, WalletDb } from '../../contracts.ts';
import { createRepository, IdempotencyRaceError } from '../index.ts';
import { tempDb } from './tempdb.ts';

const timestamp = '2026-01-01T00:00:00.000Z';
let hashCount = 0;
/** A distinct valid 64-hex token hash per call. */
const hash = () => (++hashCount).toString(16).padStart(64, '0');

describe('wallet repository', () => {
  let db: WalletDb;
  let repository: Repository;
  let sender: number;
  let recipient: number;

  beforeEach(async () => {
    ({ db } = await tempDb());
    repository = createRepository(db);
    sender = (await repository.createAccount('Sender', timestamp, hash())).id;
    recipient = (await repository.createAccount(null, timestamp, hash())).id;
  });

  async function deposit(amount: number, transactionId: TransactionId = 'TXN-DEPOSIT') {
    await repository.transaction(async tx => {
      await tx.insertTransfer({
        transaction_id: transactionId, type: 'DEPOSIT', from_id: null,
        to_id: sender, amount_paise: amount, created_at: timestamp,
      });
      expect(await tx.applyMovement(sender, amount, transactionId)).toBe(true);
    });
  }

  const recordTransfer = (tx: Parameters<Parameters<Repository['transaction']>[0]>[0], amount: number) =>
    tx.insertTransfer({
      transaction_id: 'TXN-TRANSFER', type: 'TRANSFER', from_id: sender,
      to_id: recipient, amount_paise: amount, created_at: timestamp,
    });

  it('creates accounts and returns records by ID', async () => {
    expect(await repository.getAccount(sender)).toEqual({
      id: sender, name: 'Sender', balance_paise: 0, created_at: timestamp,
      token_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await repository.getAccount(recipient))?.name).toBeNull();
    expect(await repository.getAccount(recipient + 1)).toBeUndefined();
  });

  it('updates both balances and writes the signed ledger legs with the transaction timestamp', async () => {
    await deposit(100);
    expect(await repository.transaction(async tx => {
      await recordTransfer(tx, 40);
      expect(await tx.applyMovement(sender, -40, 'TXN-TRANSFER')).toBe(true);
      expect(await tx.applyMovement(recipient, 40, 'TXN-TRANSFER')).toBe(true);
      return 'committed';
    })).toBe('committed');

    expect((await repository.getAccount(sender))?.balance_paise).toBe(60);
    expect((await repository.getAccount(recipient))?.balance_paise).toBe(40);
    expect(await repository.getTransfer('TXN-TRANSFER')).toEqual({
      id: expect.any(Number), transaction_id: 'TXN-TRANSFER', type: 'TRANSFER',
      from_id: sender, to_id: recipient, amount_paise: 40, created_at: timestamp,
    });
    expect(await repository.getTransfer('TXN-NOTFOUND')).toBeUndefined();
    expect((await db.execute({
      sql: `SELECT account_id, delta_paise, created_at FROM ledger_entries
            WHERE transaction_id = ? ORDER BY account_id`,
      args: ['TXN-TRANSFER'],
    })).rows.map(r => ({ ...r }))).toEqual([
      { account_id: sender, delta_paise: -40, created_at: timestamp },
      { account_id: recipient, delta_paise: 40, created_at: timestamp },
    ]);
    expect(await repository.auditSnapshot()).toEqual({
      total_balance_paise: '100',
      total_deposited_paise: '100',
      transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 0,
      account_balance_mismatch_count: 0,
      negative_balance_count: 0,
    });
  });

  it('stores money as INTEGER, not REAL', async () => {
    await deposit(100);
    const { rows } = await db.execute(`
      SELECT (SELECT typeof(balance_paise) FROM accounts WHERE id = ${sender}) AS balance,
             (SELECT typeof(delta_paise) FROM ledger_entries LIMIT 1) AS delta,
             (SELECT typeof(amount_paise) FROM transfers LIMIT 1) AS amount,
             (SELECT typeof(id) FROM accounts LIMIT 1) AS id`);
    expect({ ...rows[0] }).toEqual({ balance: 'integer', delta: 'integer', amount: 'integer', id: 'integer' });
  });

  it('refuses insufficient funds and credit above the cap without ledger writes', async () => {
    for (let index = 0; index < 10; index++) await deposit(100_000_000, `TXN-DEPOSIT-${index}`);
    expect((await repository.getAccount(sender))?.balance_paise).toBe(1_000_000_000);
    await repository.transaction(async tx => {
      await recordTransfer(tx, 1);
      expect(await tx.applyMovement(sender, 1, 'TXN-TRANSFER')).toBe(false);
      expect(await tx.applyMovement(recipient, -1, 'TXN-TRANSFER')).toBe(false);
    });
    expect((await repository.getAccount(sender))?.balance_paise).toBe(1_000_000_000);
    expect((await repository.getAccount(recipient))?.balance_paise).toBe(0);
    expect((await db.execute({ sql: 'SELECT id FROM ledger_entries WHERE transaction_id = ?', args: ['TXN-TRANSFER'] })).rows)
      .toEqual([]);
  });

  it('rolls back all writes on a failure inside the callback', async () => {
    const key: IdempotencyRecord = {
      key: 'retry-key', endpoint: 'POST /transfers', fingerprint: 'hash',
      response_json: '{}', created_at: timestamp,
    };

    await deposit(100);
    await expect(repository.transaction(async tx => {
      await recordTransfer(tx, 40);
      await tx.saveIdempotency(key);
      expect(await tx.applyMovement(sender, -40, 'TXN-TRANSFER')).toBe(true);
      throw new Error('simulated failure');
    })).rejects.toThrow('simulated failure');
    expect((await repository.getAccount(sender))?.balance_paise).toBe(100);
    expect(await repository.getTransfer('TXN-TRANSFER')).toBeUndefined();
    expect(await repository.auditSnapshot()).toMatchObject({ account_balance_mismatch_count: 0 });
    // The rolled-back key is free again.
    await repository.transaction(async tx => {
      expect(await tx.findIdempotency(key.key, key.endpoint)).toBeUndefined();
    });
  });

  it('never leaves a transaction open and closes the handle after commit or rollback', async () => {
    const handles: Parameters<Parameters<Repository['transaction']>[0]>[0][] = [];
    await repository.transaction(async tx => { handles.push(tx); });
    await expect(repository.transaction(async tx => { handles.push(tx); throw new Error('boom'); })).rejects.toThrow('boom');
    for (const handle of handles) await expect(handle.getAccount(sender)).rejects.toThrow('closed');
    // Both write transactions are over: a new one starts at once, and the pool holds none.
    expect(await repository.transaction(async tx => (await tx.getAccount(sender))?.id)).toBe(sender);
    await db.execute('SELECT 1');
  });

  it('rejects movement outside a live transaction and rolls back a movement without a transfer row', async () => {
    let leaked!: Parameters<Parameters<Repository['transaction']>[0]>[0];
    await repository.transaction(async tx => { leaked = tx; });
    await expect(leaked.applyMovement(sender, 1, 'TXN-MISSING')).rejects.toThrow('closed');
    await expect(repository.transaction(async tx => {
      await tx.applyMovement(sender, 1, 'TXN-MISSING');
    })).rejects.toThrow('recorded transaction');
    expect((await repository.getAccount(sender))?.balance_paise).toBe(0);
    expect((await repository.auditSnapshot()).account_balance_mismatch_count).toBe(0);
  });

  it('stores and finds idempotency responses by endpoint and prevents replacement', async () => {
    const transferKey: IdempotencyRecord = {
      key: 'retry-key', endpoint: 'POST /transfers', fingerprint: 'transfer-hash',
      response_json: '{"status":201}', created_at: timestamp,
    };
    const depositKey: IdempotencyRecord = {
      ...transferKey, endpoint: `POST /accounts/${sender}/deposit`, fingerprint: 'deposit-hash',
    };
    await repository.transaction(async tx => {
      await tx.saveIdempotency(transferKey);
      await tx.saveIdempotency(depositKey);
    });
    await repository.transaction(async tx => {
      expect(await tx.findIdempotency(transferKey.key, transferKey.endpoint)).toEqual(transferKey);
      expect(await tx.findIdempotency(depositKey.key, depositKey.endpoint)).toEqual(depositKey);
    });
    await expect(repository.transaction(tx => tx.saveIdempotency({
      ...transferKey, fingerprint: 'different',
    }))).rejects.toBeInstanceOf(IdempotencyRaceError);
    await repository.transaction(async tx => {
      expect(await tx.findIdempotency(transferKey.key, transferKey.endpoint)).toEqual(transferKey);
    });
  });

  it('turns a primary key conflict into IdempotencyRaceError and rolls the whole transaction back', async () => {
    const record: IdempotencyRecord = {
      key: 'race-key-1', endpoint: 'POST /transfers', fingerprint: 'f', response_json: '{}', created_at: timestamp,
    };
    await repository.transaction(tx => tx.saveIdempotency(record));
    await expect(repository.transaction(async tx => {
      await recordTransfer(tx, 5);
      await tx.saveIdempotency(record);
    })).rejects.toBeInstanceOf(IdempotencyRaceError);
    expect(await repository.getTransfer('TXN-TRANSFER')).toBeUndefined();
  });

  it('flags incorrect ledger legs even when their sum is zero', async () => {
    await deposit(100);
    await repository.transaction(async tx => {
      await recordTransfer(tx, 40);
      await tx.applyMovement(sender, -40, 'TXN-TRANSFER');
      await tx.applyMovement(recipient, 40, 'TXN-TRANSFER');
    });
    await db.execute({
      sql: 'UPDATE ledger_entries SET delta_paise = delta_paise / 2 WHERE transaction_id = ?',
      args: ['TXN-TRANSFER'],
    });
    expect(await repository.auditSnapshot()).toMatchObject({
      total_balance_paise: '100',
      total_deposited_paise: '100',
      transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 1,
      account_balance_mismatch_count: 2,
    });
  });

  it('reports a misdirected deposit (repository-level twin of the HTTP audit test)', async () => {
    await deposit(100);
    await db.batch([
      { sql: 'UPDATE accounts SET balance_paise = 0 WHERE id = ?', args: [BigInt(sender)] },
      { sql: 'UPDATE accounts SET balance_paise = 100 WHERE id = ?', args: [BigInt(recipient)] },
      { sql: 'UPDATE ledger_entries SET account_id = ? WHERE transaction_id = ?', args: [BigInt(recipient), 'TXN-DEPOSIT'] },
    ], 'write');
    expect(await repository.auditSnapshot()).toEqual({
      total_balance_paise: '100', total_deposited_paise: '100', transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 1, account_balance_mismatch_count: 0, negative_balance_count: 0,
    });
  });

  it('returns audit sums as decimal text, exactly, beyond the JS safe integer range', async () => {
    // Ledger-consistent but huge: 10 accounts at the 1e9 cap is only 1e10, so inflate through SQL with checks off.
    await db.execute('PRAGMA ignore_check_constraints = ON');
    await db.execute({ sql: 'UPDATE accounts SET balance_paise = ? WHERE id = ?', args: [9_000_000_000_000_000n, sender] });
    await db.execute({ sql: 'UPDATE accounts SET balance_paise = ? WHERE id = ?', args: [9_000_000_000_000_001n, recipient] });
    await db.execute('PRAGMA ignore_check_constraints = OFF');
    const snapshot = await repository.auditSnapshot();
    expect(snapshot.total_balance_paise).toBe('18000000000000001');
    expect(typeof snapshot.total_balance_paise).toBe('string');
  });
});

describe('transaction retry and lifecycle', () => {
  /** A minimal client whose transaction() fails like a busy SQLite file. */
  function busyClient(failures: number, code = 'SQLITE_BUSY') {
    const calls = { begin: 0, commit: 0, rollback: 0, close: 0, fn: 0 };
    const t = {
      execute: async () => ({ rows: [], rowsAffected: 0 }),
      commit: async () => { calls.commit++; },
      rollback: async () => { calls.rollback++; },
      close: () => { calls.close++; },
    };
    const db = {
      protocol: 'http',
      transaction: async () => {
        if (++calls.begin <= failures) throw Object.assign(new Error('database is locked'), { code });
        return t;
      },
    } as unknown as WalletDb;
    return { repository: createRepository(db), calls };
  }

  it('retries only BEGIN on busy, then runs the callback once', async () => {
    const { repository, calls } = busyClient(2);
    expect(await repository.transaction(async () => { calls.fn++; return 'ok'; })).toBe('ok');
    expect(calls).toEqual({ begin: 3, commit: 1, rollback: 0, close: 1, fn: 1 });
  });

  it('gives up after 3 BEGIN attempts without running the callback', async () => {
    const { repository, calls } = busyClient(99);
    await expect(repository.transaction(async () => { calls.fn++; })).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    expect(calls).toMatchObject({ begin: 3, fn: 0, commit: 0 });
  });

  it('does not retry an error that is not busy', async () => {
    const { repository, calls } = busyClient(99, 'SQLITE_ERROR');
    await expect(repository.transaction(async () => {})).rejects.toMatchObject({ code: 'SQLITE_ERROR' });
    expect(calls.begin).toBe(1);
  });

  it('never re-runs the callback when it fails with a busy error', async () => {
    const { repository, calls } = busyClient(0);
    await expect(repository.transaction(async () => {
      calls.fn++;
      throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
    })).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    expect(calls).toMatchObject({ begin: 1, fn: 1, rollback: 1, close: 1, commit: 0 });
  });

  it('rolls back and closes when COMMIT fails', async () => {
    const { calls } = busyClient(0);
    const db = {
      protocol: 'http',
      transaction: async () => ({
        execute: async () => ({ rows: [], rowsAffected: 0 }),
        commit: async () => { calls.commit++; throw new Error('stream lost'); },
        rollback: async () => { calls.rollback++; },
        close: () => { calls.close++; },
      }),
    } as unknown as WalletDb;
    await expect(createRepository(db).transaction(async () => 1)).rejects.toThrow('stream lost');
    expect(calls).toMatchObject({ commit: 1, rollback: 1, close: 1 });
  });

  it('two concurrent real transactions on one client both complete, one after the other', async () => {
    const { db } = await tempDb();
    const repository = createRepository(db);
    const results = await Promise.all([1, 2, 3, 4].map(n => repository.transaction(async tx => {
      await tx.saveIdempotency({
        key: `key-${n}0000`, endpoint: 'POST /transfers', fingerprint: 'f', response_json: '{}', created_at: timestamp,
      });
      return n;
    })));
    expect(results).toEqual([1, 2, 3, 4]);
  });
});

describe('account reads', () => {
  let repo: ReturnType<typeof createRepository>;

  beforeEach(async () => {
    const { db } = await tempDb();
    repo = createRepository(db);
  });

  const move = (id: TransactionId, type: 'DEPOSIT' | 'TRANSFER', from: number | null, to: number, amount: number, at: string) =>
    repo.transaction(async tx => {
      await tx.insertTransfer({ transaction_id: id, type, from_id: from, to_id: to, amount_paise: amount, created_at: at } as TransactionResponse);
      if (from !== null) expect(await tx.applyMovement(from, -amount, id)).toBe(true);
      expect(await tx.applyMovement(to, amount, id)).toBe(true);
    });

  it('lists no accounts when empty', async () => {
    expect(await repo.listAccounts()).toEqual([]);
  });

  it('lists named and unnamed accounts by ascending ID', async () => {
    const a = await repo.createAccount('Asha', timestamp, hash());
    const b = await repo.createAccount(null, timestamp, hash());
    expect(await repo.listAccounts()).toEqual([a, b]);
    expect((await repo.listAccounts()).map((x) => x.name)).toEqual(['Asha', null]);
  });

  it('finds an account by token hash and misses unknown hashes', async () => {
    const h = hash();
    const a = await repo.createAccount('A', timestamp, h);
    expect(await repo.getAccountByTokenHash(h)).toEqual(a);
    expect(await repo.getAccountByTokenHash(hash())).toBeUndefined();
  });

  it('rejects a duplicate token hash', async () => {
    const h = hash();
    await repo.createAccount('A', timestamp, h);
    await expect(repo.createAccount('B', timestamp, h)).rejects.toThrow(/UNIQUE/);
  });

  it.each(['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)])(
    'rejects malformed token hash %j',
    async (bad) => {
      await expect(repo.createAccount('A', timestamp, bad)).rejects.toThrow(/CHECK/);
    },
  );

  it('returns deposit, sent and received history, newest first with row ID tie-break', async () => {
    const a = (await repo.createAccount('A', timestamp, hash())).id;
    const b = (await repo.createAccount(null, timestamp, hash())).id;
    const c = (await repo.createAccount(null, timestamp, hash())).id;
    await move('TXN-1', 'DEPOSIT', null, a, 500, '2026-01-01T00:00:01.000Z');
    await move('TXN-2', 'TRANSFER', a, b, 100, '2026-01-01T00:00:02.000Z');
    await move('TXN-3', 'TRANSFER', a, b, 50, '2026-01-01T00:00:02.000Z'); // created_at tie with TXN-2
    await move('TXN-4', 'DEPOSIT', null, c, 10, '2026-01-01T00:00:09.000Z'); // unrelated

    expect((await repo.listAccountTransactions(a)).map((t) => t.transaction_id)).toEqual(['TXN-3', 'TXN-2', 'TXN-1']);
    expect((await repo.listAccountTransactions(b)).map((t) => t.transaction_id)).toEqual(['TXN-3', 'TXN-2']);
    expect((await repo.listAccountTransactions(a))[2]).toMatchObject({ type: 'DEPOSIT', from_id: null, to_id: a, amount_paise: 500 });
    expect((await repo.listAccountTransactions(b))[0]).toMatchObject({ type: 'TRANSFER', from_id: a, to_id: b, amount_paise: 50 });
    expect((await repo.listAccountTransactions(c)).map((t) => t.transaction_id)).toEqual(['TXN-4']);
  });

  it('returns empty history for a known account with none', async () => {
    const a = (await repo.createAccount('A', timestamp, hash())).id;
    expect(await repo.listAccountTransactions(a)).toEqual([]);
  });
});
