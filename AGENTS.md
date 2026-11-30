# AGENTS.md – Wallet API

## Project and local setup

- Node.js 24, TypeScript, Express, better-sqlite3, ULID, Vitest, and Supertest. The HTTP routes call services, and the services call the repository. Builder A owns database setup and SQL.
- Run `npm install && npm start` to start the API on loopback. `PORT` defaults to `3000`. `WALLET_DB` selects the SQLite file and defaults to `wallet.db` in the working directory.
- Use one local Node.js process and one SQLite database. Startup creates the schema for a verified empty database and rejects an unsupported schema before writing to that database. Use WAL, `synchronous=FULL`, `busy_timeout=5000`, and foreign keys.
- Run `npm test`. Tests use their own in-memory or temporary file-backed databases. Tests that exercise independent writers or file durability use a disposable file. Keep wallet data, secrets, and employer code out of Git.

## Money rules

- Store and move integer paise only. An amount must be a safe JavaScript integer from 1 through `MAX_AMOUNT` (100,000,000). Reject strings, fractions, booleans, unsafe numbers, and exponent notation. Validate the original JSON number token as well as its parsed value.
- Account balances start at zero and stay between zero and `MAX_BALANCE` (1,000,000,000). Require both accounts to exist and reject transfers to the same account.
- Run each deposit or transfer in one synchronous `BEGIN IMMEDIATE` transaction through the repository. Await no work inside it. Follow the approved order in `plan.md`: look up idempotency, check accounts, generate the reference, insert the transaction row, debit when required, call the test hook at its approved checkpoint, credit, then save the response. Any failure before commit rolls back the entire change.
- Use `applyMovement()` for every balance change after account creation. A conditional debit requires sufficient funds. A conditional credit must fit within the limit. A failed update returns a business error and commits nothing. Every successful movement writes its ledger entry in the same transaction. Database `CHECK` constraints also enforce the balance bounds.
- A committed deposit creates one positive ledger entry for its recorded recipient and amount. A transfer has one negative sender entry and one equal positive recipient entry. The audit verifies conservation, ledger attribution, reconciliation to each account, and nonnegative balances from one database snapshot.

## Idempotency, references, and API safety

- Deposit and transfer requests require one `Idempotency-Key` of 8–64 ASCII letters, digits, underscores, or hyphens. Scope keys by endpoint, including the account ID in deposit scope, and store a SHA-256 fingerprint of the canonical validated body.
- Look up and store keys inside the same write transaction as the money movement. A matching retry replays the original status and body without moving money. The same retained key with different input returns `409`. Prune keys older than 24 hours at startup.
- Generate a unique `TXN-<ULID>` reference on the server for every committed deposit or transfer and link its ledger entries to that reference.
- Parse JSON with a 10 KB limit. Malformed or oversized JSON returns `400`. Use structured errors with `error` and `message` fields. Return generic messages for unexpected failures and keep database internals and stack traces out of responses. Parameterize SQL.
- Keep the app factory independent of the listener. Crash hooks are test-only. The server runs on loopback and assumes trusted deposits. Authentication, limits beyond the wallet bounds, holds, external services, and production deployment are out of scope.

## Agent roles and ownership

Dedicated definitions live in `.codex/agents/`. Use `Act as the <role> role` to select a role.

| Role | Write scope | Responsibility |
| --- | --- | --- |
| Planner | `plan.md`, `src/contracts.ts` | Plan and define the API and repository contracts. Obtain approval for contract changes. Changes to project instructions require explicit assignment. |
| Builder A | `src/db.ts`, `src/repository/` | Database setup, repository, audit queries, and scoped unit tests. |
| Builder B | `src/validation/`, `src/errors.ts` | Request validation, HTTP error mapping, and scoped unit tests. |
| Builder C | `src/services/`, `src/routes/`, `src/app.ts`, `src/server.ts` | Money flow, routes, app composition, and server startup. |
| Tester | `tests/` | Integration tests against the approved contract. Keep existing assertions and leave implementation files alone. |
| Auditor | Read-only | Run tests and verify the ledger and balances through `GET /audit`. Report PASS or FAIL with evidence. |
| Reviewer | Read-only | Review against this guide and the approved contract. List issues by severity with file and line. |
| Docs | `README.md` | Verify examples and document setup, design, limitations, and workflow. |

## Multi-agent and working rules

- Use `src/contracts.ts` as the interface source of truth. Code against the approved contract. Report mismatches instead of editing another role's files.
- Agree on the plan and contracts before implementation. Work in assigned branches and worktrees unless the user specifies otherwise. Use scoped commits.
- Run Builder A, Builder B, and the tester after approval. Builder C starts after the data and validation changes are merged. Run the auditor, reviewer, and docs work after the API and integration tests are merged. Honor user approval gates and assign review fixes to their owners.
- Run `npm test` after each change. Prewritten integration tests may fail until the corresponding implementation is merged. Report any failure and stop after the same test fails twice. Verify the complete suite before reporting a merged change as done.
- Ask before changing an approved contract, transaction order, schema, or API shape, adding dependencies, or working outside the assigned files.

## Handoff protocol

Every step ends with a recorded handoff in `logs/handoffs.md`. The log is append-only: never edit or delete an earlier entry except to add its review and approval lines.

- **Entry.** After every step, the agent appends one entry using the template below: claims, branch and commit, `git diff --stat main`, every command run with its real output, and anything assumed or not verified. Paste output as it was printed. Never summarize or retype it.
- **Done means verified.** An agent may report "done" only after `npm run verify` passes, and must paste its real output in the entry. If it fails, the entry records `QA gate: FAIL` and the step is not done. Pass `--role <role>` so the scope check runs. Role ownership lives in `scripts/ownership.json` and must match the table above.
- **Review before the next step.** Before the next agent starts, the Reviewer checks the entry against the evidence: the commit exists, the files match `git diff --stat main`, and the test totals match a fresh `npm test` run. Any mismatch is recorded as `FALSE COMPLETION` in the Review line and the step goes back to its owner.
- **Approval.** The user approves every handoff. Record `Approved by: Anjan` or `Rejected: <reason>`. No agent starts the next step without an approved entry. An agent never writes the approval line for the user.
- **Nothing unverified is a claim.** Anything not run or not checked goes under "Assumptions / not verified", not under "Claims".

Template:

```
## [date time] <Role> – <step>
Branch / Commit:
Claims:
Files changed (git diff --stat main):
Commands run and real output:
Assumptions / not verified:
QA gate: PASS/FAIL
Review: ACCEPTED/REJECTED – reason
Approved by:
```
