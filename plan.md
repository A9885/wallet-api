# Wallet API plan

Scope comes from the wallet take-home and `AGENTS.md`. The core moves integer paise between wallets. The plan includes mandatory idempotency, transaction references, audit, and the requested verification. The transaction order and `applyMovement()` signature below are approved. On `feature/auth`, per-account token authentication is in scope and is specified in the Authentication section; it adds checks before the transaction and does not change the approved transaction order.

## Structure and ownership

| Owner | Write scope | Deliverable |
| --- | --- | --- |
| Planner | `plan.md`, `src/contracts.ts` | Approved interfaces, HTTP contract, data model, and sequencing. |
| Builder A | `src/db.ts`, `src/repository/` | Connection and schema setup, parameterised SQL, prepared statements, transaction wrapper, and audit snapshot. Only this layer touches SQLite. |
| Builder B | `src/validation/`, `src/errors.ts` | Request validators and operational error classes. |
| Builder C | `src/services/`, `src/routes/`, `src/app.ts`, `src/server.ts` | Synchronous wallet rules, request handlers, error middleware, app composition, and listener. |
| Tester | `tests/` | Vitest validation, repository, HTTP, concurrency, and crash tests. |
| Auditor and reviewer | Read-only | Auditor runs tests and checks `GET /audit`. Reviewer lists findings by severity against AGENTS.md and the approved contract. |
| Docs | `README.md` | Setup, usage examples, design decisions, and known limitations. |

Dependency direction is HTTP → services → repository. `src/app.ts` exports `createApp(db)` and wires in the repository without listening or issuing SQL. `src/server.ts` obtains the configured connection from Builder A's module and starts the listener. Tests inject a database and may inject the synchronous crash hook. Production startup supplies no hook.

After approval, assign each agent its own branch/worktree and integrate small commits. A and B can build against the approved contract in parallel. The tester can pre-write integration tests while C implements services, then routes. Each step ends with `npm test` and a summary. All tests must pass before continuing, except pre-written integration tests before C finishes. Stop and ask before changing an approved contract, data model, transaction flow, or API shape, or after the same test fails twice. Package manifests, compiler configuration, and README lie outside the assigned builder scopes, so agree on ownership before editing them.

Use the specified Node.js, TypeScript, Express, better-sqlite3, Vitest, and ulid stack. Provide `npm install`, `npm start`, and `npm test` without new dependencies outside the approved stack.

## Data model and startup

Use one local database file and one application process. `WALLET_DB` selects the file and defaults to `wallet.db`. Verify the complete expected schema and `user_version` before startup writes. Initialise only a verified empty database. Reject any unsupported schema without changing the file. Builder A enables foreign keys, WAL, `synchronous=FULL`, and `busy_timeout=5000`. Use in-memory databases for unit tests and temporary files for WAL, restart, and crash tests. Use UTC ISO timestamps in a consistent format.

| Table | Columns and constraints |
| --- | --- |
| `accounts` | `id` positive safe integer primary key, nullable `name`, integer `balance_paise` default zero with checks for `>= 0` and `<= 1000000000`, `created_at`. On `feature/auth`: `token_hash` text, not null, unique, checked to be 64 lowercase hex characters (SHA-256 of the account token). The schema `user_version` becomes 2. |
| `transfers` | Integer primary key `id`, unique `transaction_id`, `type` constrained to `DEPOSIT` or `TRANSFER`, nullable `from_id`, required `to_id`, integer `amount_paise` checked for `> 0` and `<= 100000000`, `created_at`. Both account IDs are foreign keys. A deposit requires a null sender; a transfer requires a non-null sender distinct from its recipient. |
| `ledger_entries` | Integer primary key `id`, `transaction_id` foreign key to the public reference in `transfers`, `account_id` foreign key to `accounts`, nonzero signed integer `delta_paise`, `created_at`. Enforce uniqueness of the transaction and account pair. |
| `idempotency_keys` | Required `key`, `endpoint`, SHA-256 `fingerprint`, `response_json`, and `created_at`. Primary key is `(key, endpoint)`. Store the original HTTP status and response body in the JSON envelope. |

Enforce integer storage for money. Once startup confirms the schema, prune keys strictly older than 24 hours. Pruning happens at startup only and leaves transactions and ledger entries intact. Replay protection applies while a key is retained. Accounts open at zero. All later changes go through `applyMovement(accountId, deltaPaise, transactionId)` within the caller's immediate transaction. It returns `false` if the conditional update changes zero rows. After a successful update, it inserts one ledger entry using `created_at` from the existing transaction row. It returns `true` after that insert and throws if the insert fails or does not write exactly one row.

## HTTP contract

Account and transaction amounts are in paise. Aggregate audit sums are decimal strings for exact JSON transport. All errors have shape `{error, message}`; messages are plain text and omit stack traces and database details.

| Endpoint | Request | Success | Endpoint errors |
| --- | --- | --- | --- |
| `POST /accounts` | No body or JSON `{name?}`. No token needed. | `201` with `{account: {id, name, balance, created_at}, token}` on `feature/auth`. An omitted name returns null and balance starts at zero. `token` is shown once and never returned again. | `400` invalid body or name |
| `POST /accounts/:id/deposit` | JSON `{amount}`, `Idempotency-Key`, and `Authorization: Bearer <token>` of account `:id` | `200` with `{id, balance, transaction_id}` | `401` missing or invalid token; `403` token belongs to another account; `400` invalid ID, key, or body; `404` unknown account; `409` key conflict; `422` balance limit |
| `POST /transfers` | JSON `{from, to, amount}`, `Idempotency-Key`, and `Authorization: Bearer <token>` of account `from` | `201` with `{from_balance, to_balance, transaction_id}` | `401` missing or invalid token; `403` token is not `from`'s; `400` invalid body, IDs, key, or self-transfer; `404` unknown account; `409` key conflict; `422` insufficient funds or balance limit |
| `GET /accounts` on `feature/ui` | No body. `Authorization` optional. | `200` with an array in ascending ID order; an empty database returns `[]`. On `feature/auth` every entry is `{id, name}` with no balance or `created_at`, except that with a valid token the authenticated account's own entry is the full `{id, name, balance, created_at}`. | `401` if an `Authorization` header is present but malformed or unknown |
| `GET /accounts/:id` | Positive integer account ID and `Authorization: Bearer <token>` of account `:id` | `200` with `{id, name, balance, created_at}` | `401` missing or invalid token; `403` token belongs to another account; `400` malformed ID; `404` unknown account (unreachable for a valid token, see check order) |
| `GET /accounts/:id/transfers` on `feature/ui` | Positive integer account ID and `Authorization: Bearer <token>` of account `:id` | `200` with an array of `{transaction_id, type, from, to, amount, created_at, direction}`. An existing account with no history returns `[]`. | `401` missing or invalid token; `403` token belongs to another account; `400` malformed ID; `404` unknown account (unreachable for a valid token) |
| `GET /transfers/:transactionId` | Server reference in canonical `TXN-<ULID>` form. Open on `feature/auth`, see Decisions for approval. | `200` with `{transaction_id, type, from_id, to_id, amount_paise, created_at}`. The lookup includes deposits, whose `from_id` is null. | `400` malformed reference; `404` unknown reference |
| `GET /audit` | No body. Open on `feature/auth` (documented: local demo). | `200` with `{total_balance_paise, total_deposited_paise, transfer_ledger_sum_paise, transfer_ledger_mismatch_count, account_balance_mismatch_count, negative_balance_count, ok}`. A completed audit with a failed invariant returns `ok: false`. | See shared errors |

On `feature/ui`, account history includes only committed rows where the account is the sender or recipient. Order by `created_at` descending, then by transaction row ID descending for ties. `from` is `null` and `direction` is `deposit` for deposits. Transfers use `sent` for the sender and `received` for the recipient. `amount` is positive integer paise in every entry.

After approval, Builder A implements the two read-only SQL methods in `AccountReadRepository` and wires the repository factory to return that interface. Builder C validates the path ID, returns `404` for an absent account, and maps rows to the public response. The tester verifies both routes. This work uses the existing schema and leaves deposit and transfer writes unchanged.

### Validation and error mapping

| Status and code | Cases |
| --- | --- |
| `400 validation_error` | Malformed JSON or body framing, missing required body or field, non-object or unexpected fields, invalid amount/ID/name/reference, self-transfer, missing or invalid key, or duplicate key header. |
| `400 payload_too_large` | JSON body over the 10 KB parser limit. |
| `401 unauthorized` | `Authorization` header missing on a protected route, not exactly `Bearer <token>`, repeated, a token that is not 43 base64url characters, or a token no account holds. The response carries `WWW-Authenticate: Bearer`. The message is the same for every cause. |
| `403 forbidden` | A valid token that belongs to a different account than the one in the path (`:id`) or the body (`from`). |
| `404 not_found` | Valid but unknown account or transaction reference, or an unregistered method/path. |
| `409 idempotency_conflict` | Same retained key and endpoint with a different request fingerprint. |
| `415 unsupported_media_type` | Non-JSON media type for a supplied request body, or unsupported charset/encoding. |
| `422 insufficient_funds` | Conditional debit matched zero rows after verifying the sender exists. |
| `422 balance_limit` | Conditional credit matched zero rows after verifying the recipient exists. |
| `503 database_busy` | Lock contention persists beyond the configured busy timeout. |
| `500 internal_error` | Unexpected infrastructure, SQL, reference-generation, or integrity failure. Record diagnostics locally and send a generic message. |

- Amounts must be number values passing `Number.isSafeInteger` and in `1..100000000`. Reject numeric strings, booleans, null, non-finite values, fractions, and exponents, including integer-valued scientific notation or decimals.
- Use Express JSON parsing with the requested 10 KB limit and capture the original body bytes in its verify hook. Use Node 24's JSON reviver source context to check the original token for each accepted numeric field. Path IDs are canonical positive base-10 safe integers.
- An optional account name, if present, must be a string with 1–100 characters after trimming. Transfer and deposit schemas accept only their documented fields; clients cannot supply a transaction reference.
- Require a single `Idempotency-Key` matching `[A-Za-z0-9_-]{8,64}` exactly. Scope transfer keys to `POST /transfers` and deposit keys to the canonical concrete route `POST /accounts/<id>/deposit`. A deposit key on another wallet therefore has its own scope.
- Hash the UTF-8 canonical JSON of the validated body with SHA-256. Use fixed field ordering. Whitespace and property order do not change the fingerprint; a changed amount, sender, or recipient does.
- The constants and classes in `contracts.ts` are declarations. Builder B supplies matching runtime values and classes. Builders consume runtime exports from their owning modules and use type-only imports from the contract.

## Authentication (`feature/auth`)

**Token.** `POST /accounts` generates 32 random bytes with `crypto.randomBytes(32)`, encodes them as base64url without padding (43 characters), returns the token once in the `201` body, and stores only `token_hash`, the lowercase hex SHA-256 of the token's UTF-8 bytes. The token is never logged, never stored, never returned by any other route, never part of an idempotency fingerprint or stored replay body, and never appears in error messages. Account creation itself needs no token.

**Header.** Protected routes read `Authorization: Bearer <token>`. `parseBearerToken` returns null when the header is absent and throws `401` when it is present but malformed (wrong scheme, repeated header, token not matching `[A-Za-z0-9_-]{43}`).

**Authentication.** `requireAuth` hashes the presented token, looks the hash up through the unique `token_hash` index, and confirms the stored hash with `tokenHashesEqual` (`crypto.timingSafeEqual` on equal-length buffers) before accepting. No account holding the hash is a `401`. The result is `request.auth = {account_id}`. `optionalAuth` is used only by `GET /accounts`.

**Authorization.** `assertOwner` compares the authenticated account ID with the account in the path or body and throws `403` on a mismatch. Ownership is decided only from the token, never from client-supplied account data.

**Order of checks.** Authentication (`401`) comes first on every protected route, before any other work. Then: (1) path routes validate the ID (`400`) and check ownership (`403`) before the body or key is examined, so a caller cannot probe another account with a valid token. A `403` is returned even when the target account does not exist, so tokens cannot be used to learn which IDs exist. (2) `POST /transfers` needs `from` from the body, so it validates the body and key (`400`) and then checks ownership (`403`). (3) Only then do `404`, `409` and `422` apply. Authentication and ownership run before idempotency lookup, so replays require the token too. The approved transaction order below is unchanged; these checks happen before `runInTransaction` starts.

**Idempotency with auth.** Keys, scopes and fingerprints are unchanged. A replay of a stored response still returns the original status and body, and still needs the owner's token.

**Routes.**

| Route | Auth |
| --- | --- |
| `POST /accounts` | none |
| `POST /accounts/:id/deposit` | `requireAuth`, owner of `:id` |
| `POST /transfers` | `requireAuth`, owner of `from` |
| `GET /accounts/:id`, `GET /accounts/:id/transfers` | `requireAuth`, owner of `:id` |
| `GET /accounts` | `optionalAuth`; the caller's own entry gets the balance, all others stay `{id, name}` |
| `GET /transfers/:transactionId`, `GET /audit` | none (see Decisions for approval) |

**Migration.** `SCHEMA_VERSION` becomes 2 and `accounts` gains `token_hash`. There is no in-place migration: a database with the old schema fails the existing full-schema check and is refused with the existing unsupported-schema message, before any write. The existing `wallet.db` therefore has to be moved or replaced (or a new `WALLET_DB` used). Old accounts have no token and cannot be recovered.

**Ownership of the work (no change to the table above).** Builder A: `token_hash` column, `user_version` 2, `createAccount(name, createdAt, tokenHash)`, `getAccountByTokenHash`, and unit tests. Builder B: `src/validation/auth.ts` (`generateToken`, `hashToken`, `tokenHashesEqual`, `parseBearerToken`, `requireAuth`, `optionalAuth`, `assertOwner`), the `UnauthorizedError` and `ForbiddenError` classes and their mapping in `src/errors.ts`, and unit tests. Builder C: generate the token and hash in account creation, return `{account, token}`, apply the middleware and ownership checks per the route table, trim `GET /accounts` entries, and keep `GET /accounts/:id`'s account lookup behind the ownership check. Tester: the Authentication group below. UI Builder (`web/`) and Docs follow after the API is merged.

### Decisions for approval

Defaults below are what this plan specifies. Say if you want any changed before Builder A starts.

1. **`GET /transfers/:transactionId` stays open** (it is not in the protected list). It returns sender, recipient and amount to anyone who knows a reference, which weakens the privacy that the other routes now enforce. Alternative: require the token of the sender or recipient. The UI's "Find a transfer" would then work only for references involving a locally held account.
2. **`GET /audit` stays open** as requested; it returns only aggregate totals and counts. It is documented as acceptable for a local demo.
3. **A bad `Authorization` header on `GET /accounts` is a `401`**, not ignored, so a client with a stale token learns about it instead of silently seeing a public list.
4. **`403` before `404`**: a valid token acting on a nonexistent account ID gets `403`, so tokens cannot be used to enumerate accounts.
5. **No recovery, expiry, rotation or revocation.** A lost token means an unusable account. `POST /accounts` is not idempotent, so a lost response also leaves an account nobody can use. Tokens are 256-bit, so there is no rate limiting or lockout in this scope.
6. **Existing databases are refused** (including the current `wallet.db`), as specified. Their accounts and balances cannot be opened by this version.
7. **`POST /accounts` response shape changes** from the account object to `{account, token}`, and `GET /accounts` entries lose `balance` for other accounts. The UI, the existing integration tests and the README examples must be updated; the sidebar can then show balances only for accounts whose token is held in this browser.
8. **`AGENTS.md` still says authentication is out of scope** (Idempotency, references, and API safety). Updating that line, and the README "Managing risk" text, needs your explicit assignment; this plan does not edit `AGENTS.md`.
9. **Transport and storage risks.** Tokens travel in a header over plain loopback HTTP, and the UI keeps them in `sessionStorage`, which any script on the page can read. Acceptable for this local demo; not for production.

## Deposit and transfer transactions

Each write uses one synchronous `runInTransaction(fn)` call backed by better-sqlite3's immediate transaction wrapper. Keep network calls and awaits outside the callback. Propagate any error out of the callback to roll back all writes, including the transaction, ledger, balances, and idempotency record. Return the response snapshot from the callback and send it only after commit. [better-sqlite3 transaction API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#transactionfunction)

### Deposit

1. Before the transaction, validate the ID, key, and body. Derive the scope and fingerprint.
2. Begin the immediate transaction. Look up the key first. Return the stored status and body on a match, or raise `409` on a fingerprint conflict. Refusals do not reserve a key.
3. Confirm the account exists or raise `404`. Generate a server-only reference using `TXN-` plus a ULID. Call `insertTransfer()` for the `DEPOSIT` row with a null sender before any ledger write.
4. Run the test hook at `before-deposit-credit`, if supplied.
5. Apply a positive movement to the account. Require the existing balance to be at most `MAX_BALANCE - amount` in the update predicate. A zero-row update raises `422`, rolling back the transfer record. A successful update writes one positive ledger entry under the same reference.
6. Read the updated balance with `getAccount()` inside the same immediate transaction. Build the response snapshot, save it with the fingerprint under the key, and return the snapshot from the callback for commit.

### Transfer

1. Before the transaction, validate IDs, reject identical accounts, and validate key and body. Derive the scope and fingerprint.
2. Begin the immediate transaction and handle key replay or conflict before checking mutable state.
3. Confirm both accounts exist or raise `404`. Generate a server-only `TXN-` plus ULID reference and call `insertTransfer()` for the `TRANSFER` row before any ledger write.
4. Debit the sender through `applyMovement()` with a conditional update requiring `balance_paise >= amount`. A zero-row update raises `422`. The successful update adds a negative ledger entry.
5. Run the test hook at `after-first-movement`, if supplied, after the debit and before the credit.
6. Credit the recipient through `applyMovement()` with the same cap predicate used for deposits. Add its positive ledger entry. A zero-row credit raises `422` and rolls back the debit, its entry, and the transfer row.
7. Read both updated balances with `getAccount()` inside the same immediate transaction. Save the `201` response snapshot with the fingerprint under the key, then return the snapshot from the callback for commit. Replay returns the stored status and body, including the original reference and balances, even after subsequent wallet changes.

## Audit

Read all audit fields in a single SQLite snapshot. Sum using exact integers and serialize aggregate sums as decimal strings.

1. Compare the sum of all account balances with the sum of committed `DEPOSIT` amounts.
2. Every `TRANSFER` must have exactly the expected sender debit and recipient credit, and the pair must sum to zero. Every `DEPOSIT` must have exactly one positive ledger entry matching the recorded recipient and amount. Report the count of both types of mismatch through `transfer_ledger_mismatch_count`. `transfer_ledger_sum_paise` sums only `TRANSFER` entries.
3. Compare each account balance with the sum of that account's ledger entries, treating an empty ledger as zero. Count mismatches independently of the global totals.
4. Count negative balances. Set `ok` only if all four checks pass.

The auditor runs the tests, calls `GET /audit`, and reports PASS or FAIL with the response and relevant test output. The concurrency replay test and retained key uniqueness provide evidence of idempotency during the retention window.

## Test list

Use isolated memory or file databases and ephemeral ports. Run HTTP checks through the separately exported app. Use temporary files and separate processes only where required to exercise file locks or crash recovery.

| Group | Cases and evidence |
| --- | --- |
| Core | Create and read an empty wallet; deposit expected paise; successful transfer updates both balances and conserves money; insufficient funds returns `422` and leaves both balances, transaction rows, ledger, and keys unchanged. |
| Edge and HTTP | Test amount boundaries, zero, negative, over-limit, fractional, exponent, string, boolean, null, and non-finite input. Cover malformed or oversized JSON, unsupported media, invalid IDs and names, missing or duplicate key headers, unknown accounts, and self-transfer. Test exact max balance and overflow for both deposit and recipient credit. Assert the error shape and full rollback. |
| Idempotency | Same-key same-body deposit and transfer replay the original status, response, and reference even after other movements. Equivalent whitespace/field order replays; changed payload gives `409`. Check separate endpoint scopes, failed operations leaving the key available, and startup pruning strictly older than 24 hours while preserving unexpired keys and history. |
| References | Both operation types return unique server-generated references; all ledger rows share the correct reference. Lookup returns exact details for both types. Malformed and unknown references return `400` and `404`. |
| Account reads on `feature/ui` | Check an empty account list, then verify exact fields and balances for named and unnamed accounts. Verify deposit, sent, and received history entries, newest-first order including a timestamp tie, exclusion of unrelated and refused transactions, and one entry for an idempotent replay. Expect `[]` for a known account with no history, `400` for a malformed ID, and `404` for an unknown account. |
| Auth on `feature/auth` | For `POST /accounts/:id/deposit`, `POST /transfers`, `GET /accounts/:id` and `GET /accounts/:id/transfers`: no header, wrong scheme, repeated header, malformed token, and an unknown well-formed token each return `401` with `WWW-Authenticate: Bearer` and the same message, and change nothing. A valid token for another account returns `403`, changes nothing, and does so even for a nonexistent target ID. The owner's token succeeds on every protected route. A transfer with the receiver's token returns `403`. `POST /accounts` returns `{account, token}` with a 43-character base64url token whose SHA-256 equals the stored `token_hash`; the token never appears again in any response (check every route and the stored replay JSON). `GET /accounts` without a token returns only `{id, name}`; with a token only that account's entry has `balance` and `created_at`; a bad header returns `401`. Idempotent replays work with the owner's token, fail with no or another token, and a changed body still returns `409` for the owner. Two accounts get different tokens. `GET /audit` and `GET /transfers/:id` stay open. A version-1 database is refused with the unsupported-schema message and is not modified. |
| Concurrency 1 | Fund a sender with 100 paise. Release ten 30-paise requests to distinct recipients with distinct keys. Expect three `201` and seven `422`, sender balance 10, three credited recipients, and total 100. |
| Concurrency 2 | Release ten identical requests with one key against a funded sender. Expect ten identical `201` responses and one committed transaction, one debit, and one credit. Use independent connections to the same test file for both concurrency scenarios so SQLite lock contention is exercised. |
| Crash safety | Implemented tests inject a failure after the debit and verify full rollback. A file-backed test closes and reopens the database, then verifies persisted state and exact replay. Subprocess termination before commit (after the first movement), after the key save, and after commit before the response is **Deferred – see [README Known limitations](README.md#known-limitations)**. |
| Audit | Check empty and clean databases. Use isolated corruption fixtures for a missing or wrong transfer ledger leg, a deposit ledger entry credited to the wrong account, a per-account balance drift that preserves global totals, an incorrect deposit total, and a negative balance. Check the individual counters and `ok: false`. |

## README outline

- Setup and commands. Provide Node prerequisites, `npm install`, `npm start`, and `npm test`. Identify `wallet.db` and temporary test databases. Include a keyed deposit, transfer, reference lookup, and audit example.
- Design decisions. Explain integer paise, conditional updates and limits, synchronous immediate transactions, co-committed ledger and replay records, and SQLite durability settings.
- Authentication (`feature/auth`). Explain per-account bearer tokens, that the token is shown once, curl examples with tokens for deposit, transfer, and reads, the 401/403 rules, that `GET /audit` and reference lookup are open for the local demo, and that old databases must be replaced.
- Limitations. Document local single-process operation, startup-only 24-hour key cleanup, the single-file operational model, and the checks delivered. Auth, rate/daily limits, holds/claims, Kafka, and microservices are out of scope.
- Production path. First add database backups and a tested restore procedure. Then consider access controls, monitoring, and schema migration tooling. Keep secrets and generated data out of the submission.
