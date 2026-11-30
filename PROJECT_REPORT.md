# Wallet project report

State at `main` commit `b627fa9` (2026-12-01). Facts below come from the repo and from checks run in this session. Anything not checked is listed under "Gaps".

## 1. What it is

A local wallet service that moves integer paise (₹ × 100) between accounts, with a React web UI. One Node.js 24 process, one SQLite file, bound to loopback. No authentication; deposits are trusted. It was built contract-first by role-scoped agents, with a recorded handoff log.

Stack: TypeScript, Express 5, better-sqlite3, ULID, Vitest, Supertest. UI: React, Vite, plain CSS, no UI library.

## 2. Architecture

```
Browser (React SPA, web/)
   │  /api/*  (Vite dev proxy → 127.0.0.1:3000, strips /api; no CORS changes)
   ▼
Express app  src/app.ts            composition only; no listener (src/server.ts listens)
   ▼
Routes       src/routes/index.ts   HTTP ⇄ service; body limits, error middleware
   ▼
Services     src/services/wallet.ts   money rules, one synchronous transaction per write
   ▼
Repository   src/repository/index.ts  only layer that runs SQL (parameterized)
   ▼
SQLite       src/db.ts             schema, WAL, synchronous=FULL, busy_timeout=5000, FKs
```

Validation (`src/validation/`) and error classes (`src/errors.ts`) sit beside the routes and are used by them. `src/contracts.ts` is the interface source of truth: request and response types, error codes, repository interfaces.

### API

| Endpoint | Purpose |
| --- | --- |
| `POST /accounts` | Create account (optional name, balance 0) |
| `GET /accounts` | List accounts, ascending ID (added for the UI) |
| `GET /accounts/:id` | One account |
| `POST /accounts/:id/deposit` | Deposit; needs `Idempotency-Key` |
| `POST /transfers` | `{from, to, amount}`; needs `Idempotency-Key` |
| `GET /accounts/:id/transfers` | Account history, newest first, with `direction` (added for the UI) |
| `GET /transfers/:transactionId` | Lookup by `TXN-<ULID>` reference |
| `GET /audit` | Ledger and balance invariants, `ok` flag |

Errors are always `{error, message}`. Codes: `validation_error`, `not_found`, `idempotency_conflict`, `payload_too_large`, `unsupported_media_type`, `insufficient_funds`, `balance_limit`, `database_busy`, `internal_error`.

### Data model (SQLite)

Tables: `accounts`, `transfers` (type `DEPOSIT` or `TRANSFER`), `ledger_entries`, `idempotency_keys`. `CHECK` constraints back the rules in code: balance between 0 and 1,000,000,000 paise, amount between 1 and 100,000,000, non-zero ledger deltas. Startup creates the schema only for a verified empty database and refuses an unsupported schema before writing.

### Money and safety rules

- Amounts are safe integers, 1 to 100,000,000 paise. Strings, fractions, booleans and exponent notation are rejected, including by checking the original JSON number token.
- Every deposit or transfer runs in one synchronous `BEGIN IMMEDIATE` transaction. Order: idempotency lookup, account checks, generate reference, insert transaction row, conditional debit, test hook, conditional credit, save response. Any failure before commit rolls everything back.
- `applyMovement()` is the only balance-changing path after account creation. A debit needs sufficient funds and a credit must fit the cap; each success writes a ledger entry in the same transaction.
- Idempotency: key is 8–64 of `A-Za-z0-9_-`, scoped per endpoint (deposit scope includes the account ID), stored with a SHA-256 fingerprint of the canonical body. A replay returns the original status and body without moving money; the same key with different input returns `409`. Keys older than 24 hours are pruned at startup.
- References are server-generated `TXN-<ULID>`.
- JSON limit is 10 KB. Unexpected failures return generic messages; no stack traces or database detail.
- `GET /audit` checks conservation, ledger attribution, reconciliation to each account, and non-negative balances from one snapshot.

## 3. Web UI design

Layout: a 220px sticky sidebar and a main panel showing only the selected account. Below about 720px the sidebar becomes a top dropdown with the "+" button and the audit badge.

| Piece | File | Behaviour |
| --- | --- | --- |
| Shell, selection | `web/src/App.tsx` | Data loading; selected account kept in `?account=N` (push on select, `popstate` handled); unknown ID falls back to the first account and rewrites the URL |
| Sidebar | `web/src/Sidebar.tsx` | Listbox with avatars and balances, roving focus (Up/Down/Home/End move, Enter selects), inline "+" create form, audit badge |
| Main panel | `web/src/Panel.tsx` | "<name>'s wallet", large balance, `Account #<id>`; keyed on account ID so forms, errors and Retry state reset on switch |
| Deposit / Transfer | `Deposit.tsx`, `Transfer.tsx` | ₹ input; Transfer "from" is fixed, "to" lists the other accounts |
| History | `History.tsx` | Skeleton while loading; counterparty name, time, reference with copy button; green "+" for deposit/received, red "−" for sent |
| Find a transfer | `Find.tsx` | Reference lookup and receipt card; 404 shows "No transaction found with that reference" |
| Shared | `api.ts`, `money.ts`, `useMutation.ts`, `types.ts` | Fetch wrapper, rupee/paise conversion and validation, pending/error/Retry logic |

Money handling in the browser: rupees are parsed from the typed string, validated (empty, zero, negative, more than 2 decimals, exponent, over the cap are rejected inline), then converted with `Math.round(rupees * 100)`. Balances are never computed in the browser; accounts, history and audit are re-fetched after every action. Each new action gets a fresh `crypto.randomUUID()` key. After a network error, Retry resends the same key and body; the key is dropped after success or any answered error. Buttons are disabled while pending.

Visual design: light background with dark mode via `prefers-color-scheme`, one accent colour, 12px rounded cards with thin borders, system font. Colour carries meaning only (green received/success, red sent/error). Labelled inputs, visible focus rings, and an `aria-live` toast region.

## 4. How it was built

Contract-first with role-scoped agents (`.codex/agents/*.toml`; ownership table in `AGENTS.md`): Planner (`plan.md`, `contracts.ts`), Builder A (database and repository), Builder B (validation and errors), Builder C (services, routes, app), Tester (`tests/`), Auditor and Reviewer (read-only), Docs (README). A and B and the Tester ran in parallel in separate worktrees; C started after A and B merged.

Later work in this session: a UI Builder (`web/` only) built the first UI, then reworked it into the sidebar layout. Builder A added `listAccounts` and `listAccountTransactions`; Builder C added the two read routes. All of it merged to `main` through `feature/ui`.

Handoff process (merged as `b53fd97`): `AGENTS.md` now has a "Handoff protocol". `npm run verify` (`scripts/verify.mjs`) runs typecheck, tests against a baseline (`logs/test-baseline.txt`, currently 98), a per-role file-scope check from `scripts/ownership.json`, a tracked db/`.env` check and a secret-pattern scan. `logs/handoffs.md` holds an entry per step, backfilled for earlier steps.

## 5. Verification evidence

| Check | Result | When |
| --- | --- | --- |
| `npm run verify` on `main` | PASS: typecheck, 98 tests, no tracked db/`.env`, no secret patterns | after commit `b627fa9` |
| Tests | 98 = 90 backend (integration, repository, validation, audit, WAL concurrency, injected-failure rollback) + 8 for the verify script | same run |
| UI, first version | Create, deposit, transfer, insufficient funds, amount validation, from == to, find and 404, simulated network Retry (same key and body, credited once), audit badge | driven in the in-app browser |
| UI, sidebar version | `?account=` load, reload and invalid-ID fallback; keyboard nav; form reset on switch; correct per-account history and signs; deposit and transfer refresh sidebar, history, audit; "+" create auto-selects; Retry cleared on switch; mobile dropdown at 375px | driven in the in-app browser |

## 6. Gaps and risks

- No auth or per-account access control; deposits are trusted. Unsafe for autonomous agents as-is (stated in the README).
- Subprocess-kill crash tests (before commit, after key save, after commit before response) are deferred; only injected-failure and graceful-reopen tests exist.
- No automated tests for `web/`; UI checks above were manual.
- Not verified: dark-mode appearance, WCAG contrast, screen-reader behaviour, and a Retry that succeeds after a real network outage (the Retry test used a patched `fetch`).
- A malformed reference such as `TXN-NOPE` shows the API's 400 message, not the "No transaction found" text.
- Two accounts with the same name differ in the "To" dropdown only by the "Account #id" suffix.
- Account names accept malformed UTF-8 and store replacement characters.
- Auditor and Reviewer reports are not in the repo; their handoff entries say so and their `Approved by` / `Review` lines are open.
- Handoff scope check compares the whole branch to `main`, so it passes only on a branch holding a single role's changes. Entries' test totals for old steps were not re-run.
- Nothing is pushed to a remote.
