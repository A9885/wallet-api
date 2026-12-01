import type { Database } from 'better-sqlite3';
import type {
  AccountReadRepository,
  AccountRecord,
  AuditSnapshot,
  IdempotencyEndpoint,
  IdempotencyRecord,
  Repository,
  TransactionId,
  TransactionResponse,
  TransferRecord,
} from '../contracts.ts';

const MAX_BALANCE: typeof import('../contracts.ts').MAX_BALANCE = 1_000_000_000;

export function createRepository(db: Database): AccountReadRepository {
  const createAccount = db.prepare<[string | null, string, string], AccountRecord>(`
    INSERT INTO accounts (name, created_at, token_hash) VALUES (?, ?, ?)
    RETURNING id, name, balance_paise, created_at, token_hash
  `);
  const getAccountByTokenHash = db.prepare<[string], AccountRecord>(`
    SELECT id, name, balance_paise, created_at, token_hash FROM accounts WHERE token_hash = ?
  `);
  const getAccount = db.prepare<[number], AccountRecord>(`
    SELECT id, name, balance_paise, created_at, token_hash FROM accounts WHERE id = ?
  `);
  const listAccounts = db.prepare<[], AccountRecord>(`
    SELECT id, name, balance_paise, created_at, token_hash FROM accounts ORDER BY id ASC
  `);
  const listAccountTransactions = db.prepare<[number, number], TransferRecord>(`
    SELECT id, transaction_id, type, from_id, to_id, amount_paise, created_at
    FROM transfers WHERE from_id = ? OR to_id = ?
    ORDER BY created_at DESC, id DESC
  `);
  const moveBalance = db.prepare<{ accountId: number; delta: number; maxBalance: number }>(`
    UPDATE accounts SET balance_paise = balance_paise + @delta
    WHERE id = @accountId
      AND ((@delta < 0 AND balance_paise >= -@delta)
        OR (@delta > 0 AND balance_paise <= @maxBalance - @delta))
  `);
  const insertLedgerEntry = db.prepare<[number, number, TransactionId]>(`
    INSERT INTO ledger_entries (account_id, delta_paise, transaction_id, created_at)
    SELECT ?, ?, transaction_id, created_at FROM transfers WHERE transaction_id = ?
  `);
  const insertTransfer = db.prepare<[TransactionId, TransactionResponse['type'], number | null, number, number, string]>(`
    INSERT INTO transfers (transaction_id, type, from_id, to_id, amount_paise, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const getTransfer = db.prepare<[TransactionId], TransferRecord>(`
    SELECT id, transaction_id, type, from_id, to_id, amount_paise, created_at
    FROM transfers WHERE transaction_id = ?
  `);
  const findIdempotency = db.prepare<[string, IdempotencyEndpoint], IdempotencyRecord>(`
    SELECT key, endpoint, fingerprint, response_json, created_at
    FROM idempotency_keys WHERE key = ? AND endpoint = ?
  `);
  const saveIdempotency = db.prepare<IdempotencyRecord>(`
    INSERT INTO idempotency_keys (key, endpoint, fingerprint, response_json, created_at)
    VALUES (@key, @endpoint, @fingerprint, @response_json, @created_at)
  `);

  const accountBalances = db.prepare<[], { id: bigint; balance_paise: bigint }>(`
    SELECT id, balance_paise FROM accounts
  `).safeIntegers();
  const ledgerEntries = db.prepare<[], { account_id: bigint; delta_paise: bigint; type: string | null }>(`
    SELECT l.account_id, l.delta_paise, t.type
    FROM ledger_entries l LEFT JOIN transfers t USING (transaction_id)
  `).safeIntegers();
  const deposits = db.prepare<[], { amount_paise: bigint }>(`
    SELECT amount_paise FROM transfers WHERE type = 'DEPOSIT'
  `).safeIntegers();
  const ledgerMismatches = db.prepare<[], { count: number }>(`
    SELECT COUNT(*) AS count FROM (
      SELECT t.transaction_id
      FROM transfers t LEFT JOIN ledger_entries l USING (transaction_id)
      GROUP BY t.transaction_id
      HAVING COUNT(l.id) <> CASE WHEN t.type = 'DEPOSIT' THEN 1 ELSE 2 END
        OR COUNT(CASE WHEN l.account_id = t.to_id AND l.delta_paise = t.amount_paise THEN 1 END) <> 1
        OR (t.type = 'TRANSFER'
          AND COUNT(CASE WHEN l.account_id = t.from_id AND l.delta_paise = -t.amount_paise THEN 1 END) <> 1)
    )
  `);

  const audit = db.transaction((): AuditSnapshot => {
    const ledgerBalances = new Map<bigint, bigint>();
    let transferLedgerSum = 0n;
    for (const row of ledgerEntries.iterate()) {
      ledgerBalances.set(row.account_id, (ledgerBalances.get(row.account_id) ?? 0n) + row.delta_paise);
      if (row.type === 'TRANSFER') transferLedgerSum += row.delta_paise;
    }

    let balanceSum = 0n;
    let balanceMismatches = 0;
    let negativeBalances = 0;
    for (const { id, balance_paise } of accountBalances.iterate()) {
      balanceSum += balance_paise;
      if (balance_paise !== (ledgerBalances.get(id) ?? 0n)) balanceMismatches++;
      if (balance_paise < 0n) negativeBalances++;
    }

    let depositSum = 0n;
    for (const { amount_paise } of deposits.iterate()) depositSum += amount_paise;

    return {
      total_balance_paise: `${balanceSum}`,
      total_deposited_paise: `${depositSum}`,
      transfer_ledger_sum_paise: `${transferLedgerSum}`,
      transfer_ledger_mismatch_count: ledgerMismatches.get()!.count,
      account_balance_mismatch_count: balanceMismatches,
      negative_balance_count: negativeBalances,
    };
  });

  return {
    createAccount(name, createdAt, tokenHash) {
      return createAccount.get(name, createdAt, tokenHash)!;
    },
    getAccountByTokenHash(tokenHash) {
      return getAccountByTokenHash.get(tokenHash);
    },
    getAccount(id) {
      return getAccount.get(id);
    },
    listAccounts() {
      return listAccounts.all();
    },
    listAccountTransactions(id) {
      return listAccountTransactions.all(id, id);
    },
    applyMovement(accountId, deltaPaise, transactionId) {
      if (!db.inTransaction) throw new Error('Movement requires an active transaction');
      const update = moveBalance.run({ accountId, delta: deltaPaise, maxBalance: MAX_BALANCE });
      if (update.changes === 0) return false;
      const ledger = insertLedgerEntry.run(accountId, deltaPaise, transactionId);
      if (ledger.changes !== 1) throw new Error('Movement requires a recorded transaction');
      return true;
    },
    insertTransfer(transfer) {
      insertTransfer.run(
        transfer.transaction_id, transfer.type, transfer.from_id,
        transfer.to_id, transfer.amount_paise, transfer.created_at,
      );
    },
    getTransfer(transactionId) {
      return getTransfer.get(transactionId);
    },
    findIdempotency(key, endpoint) {
      return findIdempotency.get(key, endpoint);
    },
    saveIdempotency(record) {
      saveIdempotency.run(record);
    },
    auditSnapshot() {
      return audit.deferred();
    },
    runInTransaction<T>(fn: () => T): T {
      return db.transaction(fn).immediate();
    },
  };
}
