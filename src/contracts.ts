import type { Database } from 'better-sqlite3';
import type { Express } from 'express';

export declare const MAX_AMOUNT: 100_000_000;
export declare const MAX_BALANCE: 1_000_000_000;

export type AccountId = number;
export type TransactionId = `TXN-${string}`;
export type UtcTimestamp = string;
export type DecimalPaise = `${bigint}`;

export interface CreateAccountRequest {
  name?: string;
}

export interface DepositRequest {
  amount: number;
}

export interface TransferRequest {
  from: AccountId;
  to: AccountId;
  amount: number;
}

export interface AccountResponse {
  id: AccountId;
  name: string | null;
  balance: number;
  created_at: UtcTimestamp;
}

export type ListAccountsResponse = AccountResponse[];

export interface DepositResponse {
  id: AccountId;
  balance: number;
  transaction_id: TransactionId;
}

export interface TransferResponse {
  from_balance: number;
  to_balance: number;
  transaction_id: TransactionId;
}

interface TransactionFields {
  transaction_id: TransactionId;
  to_id: AccountId;
  amount_paise: number;
  created_at: UtcTimestamp;
}

export type TransactionResponse = TransactionFields & (
  | { type: 'DEPOSIT'; from_id: null }
  | { type: 'TRANSFER'; from_id: AccountId }
);

export type AccountTransferResponse = Pick<TransactionResponse, 'transaction_id' | 'created_at'> & {
  to: AccountId;
  amount: number;
} & (
  | { type: 'DEPOSIT'; from: null; direction: 'deposit' }
  | { type: 'TRANSFER'; from: AccountId; direction: 'sent' | 'received' }
);

export type ListAccountTransfersResponse = AccountTransferResponse[];

export interface AuditSnapshot {
  total_balance_paise: DecimalPaise;
  total_deposited_paise: DecimalPaise;
  transfer_ledger_sum_paise: DecimalPaise;
  transfer_ledger_mismatch_count: number;
  account_balance_mismatch_count: number;
  negative_balance_count: number;
}

export interface AuditResponse extends AuditSnapshot {
  ok: boolean;
}

export type ErrorCode =
  | 'validation_error'
  | 'not_found'
  | 'idempotency_conflict'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'insufficient_funds'
  | 'balance_limit'
  | 'database_busy'
  | 'internal_error';

export interface ErrorBody {
  error: ErrorCode;
  message: string;
}

export declare class ValidationError extends Error {
  readonly status: 400;
  readonly code: 'validation_error';
}

export declare class NotFoundError extends Error {
  readonly status: 404;
  readonly code: 'not_found';
}

export declare class ConflictError extends Error {
  readonly status: 409;
  readonly code: 'idempotency_conflict';
}

export declare class InsufficientFundsError extends Error {
  readonly status: 422;
  readonly code: 'insufficient_funds';
}

export declare class BalanceLimitError extends Error {
  readonly status: 422;
  readonly code: 'balance_limit';
}

export interface AccountRecord {
  id: AccountId;
  name: string | null;
  balance_paise: number;
  created_at: UtcTimestamp;
}

export type TransferRecord = TransactionResponse & { id: number };

export type IdempotencyEndpoint = `POST /accounts/${number}/deposit` | 'POST /transfers';

/** Idempotent replays return the original status and body. */
export interface StoredMutationResponse {
  status: 200 | 201;
  body: DepositResponse | TransferResponse;
}

export interface IdempotencyRecord {
  key: string;
  endpoint: IdempotencyEndpoint;
  fingerprint: string;
  response_json: string;
  created_at: UtcTimestamp;
}

export interface Repository {
  createAccount(name: string | null, createdAt: UtcTimestamp): AccountRecord;
  getAccount(id: AccountId): AccountRecord | undefined;
  /** After insertTransfer, returns false on a zero-row update or true after one ledger insert. Throws on ledger failure. */
  applyMovement(accountId: AccountId, deltaPaise: number, transactionId: TransactionId): boolean;
  insertTransfer(transfer: TransactionResponse): void;
  getTransfer(transactionId: TransactionId): TransferRecord | undefined;
  findIdempotency(key: string, endpoint: IdempotencyEndpoint): IdempotencyRecord | undefined;
  saveIdempotency(record: IdempotencyRecord): void;
  auditSnapshot(): AuditSnapshot;
  /** Runs one immediate transaction. The synchronous callback returns the result or throws to roll back every write. */
  runInTransaction<T>(fn: () => T): T;
}

export interface AccountReadRepository extends Repository {
  /** Lists all accounts in ascending account ID order. */
  listAccounts(): AccountRecord[];
  /** Lists committed deposits and transfers that involve the account, newest first, with descending row ID as a tie-breaker. */
  listAccountTransactions(id: AccountId): TransferRecord[];
}

export declare function openDatabase(path: string): Database;
export declare function createRepository(db: Database): Repository;

/** source is the original JSON token, before numeric parsing. */
export declare function validateAmount(value: unknown, source: string): number;
export declare function validateIdempotencyKey(value: unknown): string;
export declare function validateDepositBody(body: unknown, rawBody: Uint8Array): DepositRequest;
export declare function validateTransferBody(body: unknown, rawBody: Uint8Array): TransferRequest;

export interface CrashSimulationEvent {
  phase: 'before-deposit-credit' | 'after-first-movement' | 'after-idempotency-save' | 'after-commit-before-response';
  type: 'DEPOSIT' | 'TRANSFER';
  transaction_id: TransactionId;
}

/**
 * Synchronous and available only through test app construction. The transfer's
 * after-first-movement hook runs after the debit and before the credit.
 * before-deposit-credit runs after insertTransfer and before the deposit credit.
 */
export type CrashSimulationHook = (event: Readonly<CrashSimulationEvent>) => undefined;

export interface AppOptions {
  crashSimulationHook?: CrashSimulationHook;
}

export declare function createApp(db: Database, options?: AppOptions): Express;
