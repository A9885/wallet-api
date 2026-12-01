import type { Client } from '@libsql/client';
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

/** Thrown by TxRepository.saveIdempotency when (key, endpoint) already exists, i.e. a concurrent request committed first. The transaction is rolled back; the service re-runs the whole operation once and then replays. */
export declare class IdempotencyRaceError extends Error {}

/**
 * Operations bound to ONE open write transaction (BEGIN IMMEDIATE). Valid only inside the callback
 * passed to Repository.transaction; after commit or rollback every method rejects.
 * Order inside the callback is the approved order: findIdempotency, getAccount (all required accounts),
 * server reference, insertTransfer, applyMovement (debit when required), test hook, applyMovement (credit),
 * getAccount (response balances), saveIdempotency.
 */
export interface TxRepository {
  getAccount(id: AccountId): Promise<AccountRecord | undefined>;
  /**
   * Must follow insertTransfer. Conditional UPDATE of the balance (debit needs balance >= amount, credit needs
   * balance <= MAX_BALANCE - amount), then exactly one ledger insert using created_at from the transfer row.
   * Resolves false on a zero-row update (nothing written). Resolves true after the ledger insert.
   * Rejects if the ledger insert does not write exactly one row.
   */
  applyMovement(accountId: AccountId, deltaPaise: number, transactionId: TransactionId): Promise<boolean>;
  insertTransfer(transfer: TransactionResponse): Promise<void>;
  findIdempotency(key: string, endpoint: IdempotencyEndpoint): Promise<IdempotencyRecord | undefined>;
  /** Rejects with IdempotencyRaceError on a primary key conflict. */
  saveIdempotency(record: IdempotencyRecord): Promise<void>;
}

/** Everything outside a money transaction. Each call is one statement (or one read snapshot). */
export interface Repository {
  createAccount(name: string | null, createdAt: UtcTimestamp, tokenHash: string): Promise<AccountRecord>;
  getAccount(id: AccountId): Promise<AccountRecord | undefined>;
  /** Looks up the owner of a token by the hash's unique index. Resolves undefined when no account has it. */
  getAccountByTokenHash(tokenHash: string): Promise<AccountRecord | undefined>;
  getTransfer(transactionId: TransactionId): Promise<TransferRecord | undefined>;
  /** All fields from one snapshot (a single read batch or one statement). Sums are selected as TEXT, never converted to a JS number. */
  auditSnapshot(): Promise<AuditSnapshot>;
  /**
   * Runs `fn` in one write transaction. Resolves with fn's result after COMMIT. Any rejection from fn, or a failed
   * COMMIT, rolls back every write and rejects. The transaction is always closed (finally).
   * `fn` may await ONLY the tx methods and the awaitable test hook: no network, timers, or other I/O, and no
   * Repository (non-tx) calls, which would run outside the transaction.
   * Only opening the transaction (BEGIN) is retried on SQLITE_BUSY (at most 3 attempts, jittered); `fn` is never re-run here.
   * If COMMIT's outcome is unknown (connection lost), the call rejects; a retry with the same key is safe.
   */
  transaction<T>(fn: (tx: TxRepository) => Promise<T>): Promise<T>;
}

export interface AccountReadRepository extends Repository {
  /** Lists all accounts in ascending account ID order. */
  listAccounts(): Promise<AccountRecord[]>;
  /** Lists committed deposits and transfers that involve the account, newest first, with descending row ID as a tie-breaker. */
  listAccountTransactions(id: AccountId): Promise<TransferRecord[]>;
}

/** The one database handle type: a @libsql/client Client (remote libsql:// over HTTP, or a local file: URL). */
export type WalletDb = Client;

/**
 * url: `libsql://...`/`https://...` (remote, needs authToken) or `file:<path>` (local). `:memory:` is accepted
 * but is NOT safe with transaction() on the node driver (see plan.md); tests use temp files.
 * Never log or serialize this object: authToken is a secret.
 */
export interface DbConfig {
  url: string;
  authToken?: string;
}

/**
 * Reads TURSO_DATABASE_URL and TURSO_AUTH_TOKEN, else WALLET_DB (a path becomes `file:<path>`; `file:` URLs and
 * `:memory:` pass through), else `file:wallet.db`.
 * Throws (message never contains a secret) if: both TURSO_DATABASE_URL and WALLET_DB are set; a remote URL has no
 * TURSO_AUTH_TOKEN; VERCEL is set and TURSO_DATABASE_URL is not. There is no /tmp fallback.
 */
export declare function dbConfigFromEnv(env: Readonly<Record<string, string | undefined>>): DbConfig;

/** Thrown by verifySchema/openDatabase. reason 'uninitialised': no application tables (run `npm run db:init`). 'unsupported': any other mismatch. */
export declare class SchemaError extends Error {
  readonly reason: 'uninitialised' | 'unsupported';
}

/**
 * Creates the client (the web build for remote URLs, the node build for file: URLs), verifies the schema
 * WITHOUT writing, then prunes idempotency keys older than 24 hours.
 * With options.initialize true and an EMPTY database, runs initializeSchema first. initialize is honoured only for
 * file: URLs; a remote database is never initialised at request or start time.
 * Rejects with SchemaError (no writes made) on an uninitialised or unsupported schema.
 */
export declare function openDatabase(config: DbConfig, options?: { initialize?: boolean }): Promise<WalletDb>;

/**
 * Read-only check: schema_meta has the single row (id 1, version SCHEMA_VERSION 3), every application table, index
 * and CHECK matches the expected DDL (whitespace-normalised comparison of sqlite_schema), no extra objects,
 * and PRAGMA foreign_keys reports 1 on file: URLs. Rejects with SchemaError otherwise.
 */
export declare function verifySchema(db: WalletDb): Promise<void>;

/**
 * The only schema writer, used by `npm run db:init` and by openDatabase({initialize}). Verifies the database is empty
 * (or already exactly the expected schema, which makes it a no-op), then creates every table plus schema_meta in one
 * write batch with CREATE TABLE IF NOT EXISTS and INSERT OR IGNORE, so concurrent runs are safe. Calls verifySchema after.
 * Rejects with SchemaError (writing nothing) on any other existing schema.
 */
export declare function initializeSchema(db: WalletDb): Promise<void>;

/** Deletes idempotency keys strictly older than 24 hours before `now`. Resolves with the number deleted. Leaves transfers and ledger intact. */
export declare function pruneIdempotency(db: WalletDb, now?: Date): Promise<number>;

export declare function createRepository(db: WalletDb): AccountReadRepository;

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
/** Async middleware (a rejection reaches the error middleware). 401 unless a valid token is presented: awaits getAccountByTokenHash, confirms the stored hash with tokenHashesEqual, then sets request.auth. Runs before the body parser. */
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
 * Test-only, available only through test app construction, and awaited at its phase. It may be async, but inside the
 * transaction it must not do anything except throw, resolve, or touch the same database through its own connection.
 * The transfer's after-first-movement hook runs after the debit and before the credit.
 * before-deposit-credit runs after insertTransfer and before the deposit credit.
 * after-commit-before-response runs after COMMIT.
 */
export type CrashSimulationHook = (event: Readonly<CrashSimulationEvent>) => void | Promise<void>;

export interface AppOptions {
  crashSimulationHook?: CrashSimulationHook;
}

/** Synchronous and independent of the listener; `db` is already opened and verified. */
export declare function createApp(db: WalletDb, options?: AppOptions): Express;

/**
 * The Vercel entry. Returns an Express app that, on the first request, calls `open()` once (memoised promise),
 * then delegates to createApp(db). A rejected open() is NOT cached, so the next request retries; the failing
 * request gets a generic 503 `database_busy`-shaped error body and nothing about the cause. No module-level
 * transaction or connection state is held beyond the client object.
 */
export declare function createLazyApp(open: () => Promise<WalletDb>, options?: AppOptions): Express;
