import type { InStatement, Row, Transaction } from '@libsql/client';
import type {
  AccountReadRepository,
  AccountRecord,
  AuditSnapshot,
  IdempotencyRecord,
  TransactionId,
  TransferRecord,
  TxRepository,
  WalletDb,
} from '../contracts.ts';

const MAX_BALANCE: typeof import('../contracts.ts').MAX_BALANCE = 1_000_000_000;
const BEGIN_ATTEMPTS = 3;

/** Thrown by TxRepository.saveIdempotency when (key, endpoint) already exists. */
export class IdempotencyRaceError extends Error {
  constructor() {
    super('Idempotency key was committed by a concurrent request');
    this.name = 'IdempotencyRaceError';
  }
}

/** Every integer read from the database must be a safe JS integer; anything else is an integrity failure. */
function int(value: unknown): number {
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || (typeof value === 'bigint' && BigInt(n) !== value)) {
    throw new Error('Database returned an unsafe integer');
  }
  return n;
}

/** Money and ids are bound as bigint: the driver sends a JS number as REAL, a bigint as INTEGER (probed). */
function big(value: number): bigint {
  if (!Number.isSafeInteger(value)) throw new RangeError('Expected a safe integer');
  return BigInt(value);
}

const account = (r: Row): AccountRecord => ({
  id: int(r.id), name: r.name as string | null, balance_paise: int(r.balance_paise),
  created_at: r.created_at as string, token_hash: r.token_hash as string,
});

const transfer = (r: Row): TransferRecord => ({
  id: int(r.id), transaction_id: r.transaction_id as TransactionId, type: r.type as 'DEPOSIT' | 'TRANSFER',
  from_id: r.from_id === null ? null : int(r.from_id), to_id: int(r.to_id),
  amount_paise: int(r.amount_paise), created_at: r.created_at as string,
} as TransferRecord);

const idempotency = (r: Row): IdempotencyRecord => ({
  key: r.key as string, endpoint: r.endpoint as IdempotencyRecord['endpoint'],
  fingerprint: r.fingerprint as string, response_json: r.response_json as string, created_at: r.created_at as string,
});

const ACCOUNT_COLUMNS = 'id, name, balance_paise, created_at, token_hash';
const TRANSFER_COLUMNS = 'id, transaction_id, type, from_id, to_id, amount_paise, created_at';

const SELECT_ACCOUNT = `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`;
const SELECT_IDEMPOTENCY = `
  SELECT key, endpoint, fingerprint, response_json, created_at
  FROM idempotency_keys WHERE key = ? AND endpoint = ?`;

const MOVE_BALANCE = `
  UPDATE accounts SET balance_paise = balance_paise + :delta
  WHERE id = :accountId
    AND ((:delta < 0 AND balance_paise >= -:delta)
      OR (:delta > 0 AND balance_paise <= :maxBalance - :delta))`;
const INSERT_LEDGER = `
  INSERT INTO ledger_entries (account_id, delta_paise, transaction_id, created_at)
  SELECT ?, ?, transaction_id, created_at FROM transfers WHERE transaction_id = ?`;

// One statement, so one snapshot. Sums are CAST to TEXT: they are never converted to JS numbers.
const AUDIT = `
  SELECT
    CAST(COALESCE((SELECT SUM(balance_paise) FROM accounts), 0) AS TEXT) AS total_balance_paise,
    CAST(COALESCE((SELECT SUM(amount_paise) FROM transfers WHERE type = 'DEPOSIT'), 0) AS TEXT) AS total_deposited_paise,
    CAST(COALESCE((
      SELECT SUM(l.delta_paise) FROM ledger_entries l JOIN transfers t USING (transaction_id) WHERE t.type = 'TRANSFER'
    ), 0) AS TEXT) AS transfer_ledger_sum_paise,
    (SELECT COUNT(*) FROM (
      SELECT t.transaction_id
      FROM transfers t LEFT JOIN ledger_entries l USING (transaction_id)
      GROUP BY t.transaction_id
      HAVING COUNT(l.id) <> CASE WHEN t.type = 'DEPOSIT' THEN 1 ELSE 2 END
        OR COUNT(CASE WHEN l.account_id = t.to_id AND l.delta_paise = t.amount_paise THEN 1 END) <> 1
        OR (t.type = 'TRANSFER'
          AND COUNT(CASE WHEN l.account_id = t.from_id AND l.delta_paise = -t.amount_paise THEN 1 END) <> 1)
    )) AS transfer_ledger_mismatch_count,
    (SELECT COUNT(*) FROM accounts a
      WHERE a.balance_paise <> COALESCE((SELECT SUM(delta_paise) FROM ledger_entries WHERE account_id = a.id), 0)
    ) AS account_balance_mismatch_count,
    (SELECT COUNT(*) FROM accounts WHERE balance_paise < 0) AS negative_balance_count`;

/**
 * @libsql/client 0.18.0 (probed): a statement that fails with SQLITE_BUSY leaves its pooled connection unusable, and
 * every later COMMIT on it fails with "SQL statements in progress". reconnect() replaces the pool, which is only safe
 * when no transaction of this client is open, so file databases serialise write transactions per client (this queue)
 * and reconnect after a busy failure. Remote clients are untouched.
 */
const queues = new WeakMap<object, Promise<void>>();
async function serialised<T>(db: WalletDb, fn: () => Promise<T>): Promise<T> {
  if (db.protocol !== 'file') return fn();
  const previous = queues.get(db) ?? Promise.resolve();
  let release!: () => void;
  queues.set(db, previous.then(() => new Promise<void>(resolve => { release = resolve; })));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}
const recover = (db: WalletDb) => { if (db.protocol === 'file') db.reconnect(); };

const isBusy = (error: unknown) => /^SQLITE_(BUSY|LOCKED)/.test(String((error as { code?: unknown } | null)?.code));

function isKeyConflict(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return /^SQLITE_CONSTRAINT/.test(String(code)) && /UNIQUE|PRIMARY KEY/.test(String(message))
    && /idempotency_keys/.test(String(message));
}

function bindTx(t: Transaction, isOpen: () => boolean): TxRepository {
  const run = (stmt: InStatement) => {
    if (!isOpen()) return Promise.reject(new Error('Transaction is closed'));
    return t.execute(stmt);
  };
  return {
    async getAccount(id) {
      const { rows } = await run({ sql: SELECT_ACCOUNT, args: [big(id)] });
      return rows[0] && account(rows[0]);
    },
    async applyMovement(accountId, deltaPaise, transactionId) {
      const update = await run({
        sql: MOVE_BALANCE,
        args: { delta: big(deltaPaise), accountId: big(accountId), maxBalance: big(MAX_BALANCE) },
      });
      if (update.rowsAffected === 0) return false;
      const ledger = await run({ sql: INSERT_LEDGER, args: [big(accountId), big(deltaPaise), transactionId] });
      if (ledger.rowsAffected !== 1) throw new Error('Movement requires a recorded transaction');
      return true;
    },
    async insertTransfer(tr) {
      await run({
        sql: `INSERT INTO transfers (transaction_id, type, from_id, to_id, amount_paise, created_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
        args: [tr.transaction_id, tr.type, tr.from_id === null ? null : big(tr.from_id), big(tr.to_id),
          big(tr.amount_paise), tr.created_at],
      });
    },
    async findIdempotency(key, endpoint) {
      const { rows } = await run({ sql: SELECT_IDEMPOTENCY, args: [key, endpoint] });
      return rows[0] && idempotency(rows[0]);
    },
    async saveIdempotency(r) {
      try {
        await run({
          sql: `INSERT INTO idempotency_keys (key, endpoint, fingerprint, response_json, created_at)
                VALUES (?, ?, ?, ?, ?)`,
          args: [r.key, r.endpoint, r.fingerprint, r.response_json, r.created_at],
        });
      } catch (error) {
        if (isKeyConflict(error)) throw new IdempotencyRaceError();
        throw error;
      }
    },
  };
}

export function createRepository(db: WalletDb): AccountReadRepository {
  const one = async <T>(sql: string, args: (string | bigint)[], map: (r: Row) => T) => {
    const { rows } = await db.execute({ sql, args });
    return rows[0] && map(rows[0]);
  };

  return {
    createAccount: (name, createdAt, tokenHash) => serialised(db, async () => {
      try {
        const { rows } = await db.execute({
          sql: `INSERT INTO accounts (name, created_at, token_hash) VALUES (?, ?, ?) RETURNING ${ACCOUNT_COLUMNS}`,
          args: [name, createdAt, tokenHash],
        });
        return account(rows[0]);
      } catch (error) {
        if (isBusy(error)) recover(db);
        throw error;
      }
    }),
    getAccount: id => one(SELECT_ACCOUNT, [big(id)], account),
    getAccountByTokenHash: hash => one(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE token_hash = ?`, [hash], account),
    getTransfer: id => one(`SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE transaction_id = ?`, [id], transfer),
    async listAccounts() {
      const { rows } = await db.execute(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY id ASC`);
      return rows.map(account);
    },
    async listAccountTransactions(id) {
      const { rows } = await db.execute({
        sql: `SELECT ${TRANSFER_COLUMNS} FROM transfers WHERE from_id = ? OR to_id = ?
              ORDER BY created_at DESC, id DESC`,
        args: [big(id), big(id)],
      });
      return rows.map(transfer);
    },
    async auditSnapshot(): Promise<AuditSnapshot> {
      const r = (await db.execute(AUDIT)).rows[0];
      return {
        total_balance_paise: r.total_balance_paise as `${bigint}`,
        total_deposited_paise: r.total_deposited_paise as `${bigint}`,
        transfer_ledger_sum_paise: r.transfer_ledger_sum_paise as `${bigint}`,
        transfer_ledger_mismatch_count: int(r.transfer_ledger_mismatch_count),
        account_balance_mismatch_count: int(r.account_balance_mismatch_count),
        negative_balance_count: int(r.negative_balance_count),
      };
    },
    transaction: <T>(fn: (tx: TxRepository) => Promise<T>) => serialised(db, async (): Promise<T> => {
      // Only opening the transaction is retried; fn is never re-run.
      let t: Transaction;
      for (let attempt = 1; ; attempt++) {
        try {
          t = await db.transaction('write');
          break;
        } catch (error) {
          if (isBusy(error)) recover(db);
          if (!isBusy(error) || attempt >= BEGIN_ATTEMPTS) throw error;
          await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 200));
        }
      }
      let open = true;
      try {
        // Foreign keys are per connection and a no-op inside a transaction, so read the setting on the very
        // connection this transaction owns (file databases) instead of trusting the client-level pragma.
        if (db.protocol === 'file' && int((await t.execute('PRAGMA foreign_keys')).rows[0].foreign_keys) !== 1) {
          throw new Error('Foreign keys are not enforced on this connection');
        }
        const result = await fn(bindTx(t, () => open));
        open = false;
        await t.commit();
        return result;
      } catch (error) {
        open = false;
        try { await t.rollback(); } catch { /* already closed, or the connection is gone */ }
        throw error;
      } finally {
        open = false;
        t.close();
      }
    }),
  };
}
