# Wallet API plan

Scope comes from the wallet take-home and `AGENTS.md`. The core moves integer paise between wallets. The plan includes mandatory idempotency, transaction references, audit, and the requested verification. The transaction order and `applyMovement()` signature below are approved.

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
| `accounts` | `id` positive safe integer primary key, nullable `name`, integer `balance_paise` default zero with checks for `>= 0` and `<= 1000000000`, `created_at`. |
| `transfers` | Integer primary key `id`, unique `transaction_id`, `type` constrained to `DEPOSIT` or `TRANSFER`, nullable `from_id`, required `to_id`, integer `amount_paise` checked for `> 0` and `<= 100000000`, `created_at`. Both account IDs are foreign keys. A deposit requires a null sender; a transfer requires a non-null sender distinct from its recipient. |
| `ledger_entries` | Integer primary key `id`, `transaction_id` foreign key to the public reference in `transfers`, `account_id` foreign key to `accounts`, nonzero signed integer `delta_paise`, `created_at`. Enforce uniqueness of the transaction and account pair. |
| `idempotency_keys` | Required `key`, `endpoint`, SHA-256 `fingerprint`, `response_json`, and `created_at`. Primary key is `(key, endpoint)`. Store the original HTTP status and response body in the JSON envelope. |

Enforce integer storage for money. Once startup confirms the schema, prune keys strictly older than 24 hours. Pruning happens at startup only and leaves transactions and ledger entries intact. Replay protection applies while a key is retained. Accounts open at zero. All later changes go through `applyMovement(accountId, deltaPaise, transactionId)` within the caller's immediate transaction. It returns `false` if the conditional update changes zero rows. After a successful update, it inserts one ledger entry using `created_at` from the existing transaction row. It returns `true` after that insert and throws if the insert fails or does not write exactly one row.

## HTTP contract

Account and transaction amounts are in paise. Aggregate audit sums are decimal strings for exact JSON transport. All errors have shape `{error, message}`; messages are plain text and omit stack traces and database details.

| Endpoint | Request | Success | Endpoint errors |
| --- | --- | --- | --- |
| `POST /accounts` | No body or JSON `{name?}` | `201` with `{id, name, balance, created_at}`. An omitted name returns null and balance starts at zero. | `400` invalid body or name |
| `POST /accounts/:id/deposit` | JSON `{amount}` and `Idempotency-Key` | `200` with `{id, balance, transaction_id}` | `400` invalid ID, key, or body; `404` unknown account; `409` key conflict; `422` balance limit |
| `POST /transfers` | JSON `{from, to, amount}` and `Idempotency-Key` | `201` with `{from_balance, to_balance, transaction_id}` | `400` invalid body, IDs, key, or self-transfer; `404` unknown account; `409` key conflict; `422` insufficient funds or balance limit |
| `GET /accounts` on `feature/ui` | No body | `200` with an array of `{id, name, balance, created_at}` in ascending ID order. An empty database returns `[]`. | See shared errors |
| `GET /accounts/:id` | Positive integer account ID | `200` with `{id, name, balance, created_at}` | `400` malformed ID; `404` unknown account |
| `GET /accounts/:id/transfers` on `feature/ui` | Positive integer account ID | `200` with an array of `{transaction_id, type, from, to, amount, created_at, direction}`. An existing account with no history returns `[]`. | `400` malformed ID; `404` unknown account |
| `GET /transfers/:transactionId` | Server reference in canonical `TXN-<ULID>` form | `200` with `{transaction_id, type, from_id, to_id, amount_paise, created_at}`. The lookup includes deposits, whose `from_id` is null. | `400` malformed reference; `404` unknown reference |
| `GET /audit` | No body | `200` with `{total_balance_paise, total_deposited_paise, transfer_ledger_sum_paise, transfer_ledger_mismatch_count, account_balance_mismatch_count, negative_balance_count, ok}`. A completed audit with a failed invariant returns `ok: false`. | See shared errors |

On `feature/ui`, account history includes only committed rows where the account is the sender or recipient. Order by `created_at` descending, then by transaction row ID descending for ties. `from` is `null` and `direction` is `deposit` for deposits. Transfers use `sent` for the sender and `received` for the recipient. `amount` is positive integer paise in every entry.

After approval, Builder A implements the two read-only SQL methods in `AccountReadRepository` and wires the repository factory to return that interface. Builder C validates the path ID, returns `404` for an absent account, and maps rows to the public response. The tester verifies both routes. This work uses the existing schema and leaves deposit and transfer writes unchanged.

### Validation and error mapping

| Status and code | Cases |
| --- | --- |
| `400 validation_error` | Malformed JSON or body framing, missing required body or field, non-object or unexpected fields, invalid amount/ID/name/reference, self-transfer, missing or invalid key, or duplicate key header. |
| `400 payload_too_large` | JSON body over the 10 KB parser limit. |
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
| Concurrency 1 | Fund a sender with 100 paise. Release ten 30-paise requests to distinct recipients with distinct keys. Expect three `201` and seven `422`, sender balance 10, three credited recipients, and total 100. |
| Concurrency 2 | Release ten identical requests with one key against a funded sender. Expect ten identical `201` responses and one committed transaction, one debit, and one credit. Use independent connections to the same test file for both concurrency scenarios so SQLite lock contention is exercised. |
| Crash safety | Implemented tests inject a failure after the debit and verify full rollback. A file-backed test closes and reopens the database, then verifies persisted state and exact replay. Subprocess termination before commit (after the first movement), after the key save, and after commit before the response is **Deferred – see [README Known limitations](README.md#known-limitations)**. |
| Audit | Check empty and clean databases. Use isolated corruption fixtures for a missing or wrong transfer ledger leg, a deposit ledger entry credited to the wrong account, a per-account balance drift that preserves global totals, an incorrect deposit total, and a negative balance. Check the individual counters and `ok: false`. |

## README outline

- Setup and commands. Provide Node prerequisites, `npm install`, `npm start`, and `npm test`. Identify `wallet.db` and temporary test databases. Include a keyed deposit, transfer, reference lookup, and audit example.
- Design decisions. Explain integer paise, conditional updates and limits, synchronous immediate transactions, co-committed ledger and replay records, and SQLite durability settings.
- Limitations. Document local single-process operation, startup-only 24-hour key cleanup, the single-file operational model, and the checks delivered. Auth, rate/daily limits, holds/claims, Kafka, and microservices are out of scope.
- Production path. First add database backups and a tested restore procedure. Then consider access controls, monitoring, and schema migration tooling. Keep secrets and generated data out of the submission.
