import type { Database } from 'better-sqlite3';
import type { Express, RequestHandler } from 'express';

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

/** 32 random bytes, base64url without padding (43 characters). Shown once, in the POST /accounts response. */
export type AccountToken = string;

/** POST /accounts returns 201 with this body. The token is never returned again. */
export interface CreateAccountResponse {
  account: AccountResponse;
  token: AccountToken;
}

/** What anyone may see about an account: no balance, no created_at, no token material. */
export interface PublicAccountResponse {
  id: AccountId;
  name: string | null;
}

/**
 * GET /accounts, ascending ID. Without a valid Authorization header every entry is a
 * PublicAccountResponse. With a valid token, only that account's entry is a full AccountResponse.
 */
export type ListAccountsResponse = (PublicAccountResponse | AccountResponse)[];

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
  | 'unauthorized'
  | 'forbidden'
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

/** Missing, malformed, or unknown token. Responses carry `WWW-Authenticate: Bearer`. */
export declare class UnauthorizedError extends Error {
  readonly status: 401;
  readonly code: 'unauthorized';
}

/** Valid token, but it belongs to a different account than the one being acted on. */
export declare class ForbiddenError extends Error {
  readonly status: 403;
  readonly code: 'forbidden';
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
  /** Lowercase hex SHA-256 of the account token (64 characters). Internal: never serialized into a response. */
  token_hash: string;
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
  createAccount(name: string | null, createdAt: UtcTimestamp, tokenHash: string): AccountRecord;
  getAccount(id: AccountId): AccountRecord | undefined;
  /** Looks up the owner of a token by the hash's unique index. Returns undefined when no account has it. */
  getAccountByTokenHash(tokenHash: string): AccountRecord | undefined;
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

/** The account a request was authenticated as. Set on the request by the auth middleware. */
export interface AuthContext {
  account_id: AccountId;
}

/** Random 32-byte token, base64url, 43 characters. */
export declare function generateToken(): AccountToken;
/** Lowercase hex SHA-256 of the token's UTF-8 bytes. */
export declare function hashToken(token: AccountToken): string;
/** Constant-time comparison (crypto.timingSafeEqual) of two equal-length hex hashes. Different lengths return false. */
export declare function tokenHashesEqual(a: string, b: string): boolean;
/**
 * Parses `Authorization: Bearer <token>`. Returns null when the header is absent.
 * Throws UnauthorizedError when it is present but malformed: wrong scheme, repeated header,
 * or a token that is not exactly 43 base64url characters.
 */
export declare function parseBearerToken(header: string | undefined): AccountToken | null;
/** 401 unless a valid token is presented. Confirms the stored hash with tokenHashesEqual, then sets request.auth. */
export declare function requireAuth(repository: Repository): RequestHandler;
/** No header: continue unauthenticated. Header present: behaves like requireAuth, so a bad token is a 401. */
export declare function optionalAuth(repository: Repository): RequestHandler;
/** Throws ForbiddenError unless the authenticated account is `accountId`. */
export declare function assertOwner(auth: AuthContext | undefined, accountId: AccountId): void;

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
