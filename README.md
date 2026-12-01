# Wallet API

A TypeScript API for depositing and transferring money in integer paise. It stores data through libSQL (`@libsql/client`): a local SQLite file by default, or a hosted Turso database (see Hosted database (Turso)).

## Run and test

Use Node.js 24 and run `npm install && npm start`. The API listens on `127.0.0.1:3000` by default. Set `PORT` to use another port and `WALLET_DB` to select a local database file, for example `WALLET_DB=/tmp/demo-wallet.db npm start`. The default path is `wallet.db` in the working directory. Storage uses `@libsql/client` (`better-sqlite3` is no longer used). A new or empty file is initialised on start.

**Existing databases.** This version uses schema version 3, recorded in a `schema_meta` table. An existing `wallet.db` from schema version 1 or 2 (earlier versions of this project) is refused at startup with the unsupported-schema error, and nothing is written to it. Move or delete the old `wallet.db`, or point `WALLET_DB` at a new file. There is no migration: accounts from an old database cannot be carried over.

Run `npm test` for the Vitest suite. It currently runs 295 tests in 14 files (including 8 for the `npm run verify` script). Tests use temporary local files and nothing remote: no Turso database is contacted. They cover per-account authentication, validation, idempotent retries, concurrent transfers, rollback after an injected failure, restart persistence, schema checks, and the lazy app used on Vercel.

## Authentication

Every account has its own bearer token.

- **Getting a token.** `POST /accounts` needs no token and returns `201` with `{"account": {...}, "token": "<token>"}`. The token is 32 random bytes encoded as base64url (43 characters). It is shown once, in this response. Only its SHA-256 hash is stored, so a lost token cannot be recovered or shown again. There is no recovery, expiry, or rotation, and `POST /accounts` is not idempotent, so retrying a lost response creates a new account.
- **Using a token.** Send `Authorization: Bearer <token>` on every protected request. Treat the token as a password: do not log it or commit it.

| Route | Needs the token of |
| --- | --- |
| `POST /accounts` | nobody |
| `POST /accounts/:id/deposit` | account `:id` |
| `POST /transfers` | the `from` account |
| `GET /accounts/:id`, `GET /accounts/:id/transfers` | account `:id` |
| `GET /accounts` | optional; without a token each entry has only `id` and `name`, and a valid token adds `balance` and `created_at` to that account's own entry |
| `GET /transfers/:reference`, `GET /audit` | nobody (open) |

**Errors.** `401` (`unauthorized`, with `WWW-Authenticate: Bearer`) means the header is missing or malformed, or no account has that token. `403` (`forbidden`) means the token is valid but belongs to a different account than the one in the path or in `from`.

**Order of checks.** Authentication runs first, before the JSON body is parsed, so a request without a valid token gets `401` even if its body is malformed or oversized. Then come the path ID check (`400`) and the ownership check (`403`) for path routes, or the body and key checks (`400`) and then the ownership check for `POST /transfers`. Only after that do `404`, `409`, and `422` apply. Ownership is decided before the account is looked up, so a valid token gets `403` for any other ID, whether or not that account exists, and cannot be used to find out which IDs exist. Idempotent replays also need the owner's token.

**Open routes.** `GET /transfers/:reference` and `GET /audit` need no token because this is a local demo. Anyone who can reach the server can read the audit totals, and anyone who has a transaction reference can read its sender, recipient, and amount. Do not expose this server beyond loopback. (The Vercel demo below does expose it; see that section.)

## Try the API

Run this sequence in a second terminal. It creates two accounts and keeps each account's token from the creation response, deposits 50,000 paise into Alice's account, transfers 20,000 paise to Bob, and retries that transfer with the same key. The example uses Node.js to extract fields from JSON and generate unique keys. Tokens stay in shell variables; never paste a real token into a file you commit.

Locally the default `API_URL` of `http://127.0.0.1:3000` works as is. On the Vercel deployment the API is under `/api`, because the catch-all rewrite sends `/accounts` and the other bare paths to the web service. Set `API_URL=https://<your-deployment>/api` before running the script, which already honours it.

```sh
API_URL="${API_URL:-http://127.0.0.1:3000}"
# json_get '<js expression on j>' evaluates against the JSON read from stdin.
json_get() {
  node -p 'const j = JSON.parse(require("node:fs").readFileSync(0, "utf8")); eval(process.argv[1])' "$1"
}

# Each account is created once; the token is in this response and nowhere else.
ALICE_JSON=$(curl -fsS "$API_URL/accounts" -H 'Content-Type: application/json' -d '{"name":"Alice"}')
BOB_JSON=$(curl -fsS "$API_URL/accounts" -H 'Content-Type: application/json' -d '{"name":"Bob"}')
ALICE=$(printf '%s' "$ALICE_JSON" | json_get 'j.account.id')
ALICE_TOKEN=$(printf '%s' "$ALICE_JSON" | json_get 'j.token')
BOB=$(printf '%s' "$BOB_JSON" | json_get 'j.account.id')
BOB_TOKEN=$(printf '%s' "$BOB_JSON" | json_get 'j.token')

DEPOSIT_KEY=$(node -p 'crypto.randomUUID()')
curl -fsS "$API_URL/accounts/$ALICE/deposit" -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ALICE_TOKEN" \
  -H "Idempotency-Key: $DEPOSIT_KEY" -d '{"amount":50000}'

TRANSFER_KEY=$(node -p 'crypto.randomUUID()')
BODY=$(printf '{"from":%s,"to":%s,"amount":20000}' "$ALICE" "$BOB")
TRANSFER=$(curl -fsS "$API_URL/transfers" -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ALICE_TOKEN" \
  -H "Idempotency-Key: $TRANSFER_KEY" -d "$BODY")
printf '%s\n' "$TRANSFER"
curl -fsS "$API_URL/transfers" -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ALICE_TOKEN" \
  -H "Idempotency-Key: $TRANSFER_KEY" -d "$BODY"

REFERENCE=$(printf '%s' "$TRANSFER" | json_get 'j.transaction_id')
curl -fsS "$API_URL/accounts/$ALICE" -H "Authorization: Bearer $ALICE_TOKEN"
curl -fsS "$API_URL/accounts/$BOB/transfers" -H "Authorization: Bearer $BOB_TOKEN"
curl -fsS "$API_URL/transfers/$REFERENCE"
curl -fsS "$API_URL/audit"
```

To see the failures, request Alice's account without a token (`401`, with `WWW-Authenticate: Bearer`), or with Bob's token (`403`):

```sh
curl -i "$API_URL/accounts/$ALICE"
curl -i "$API_URL/accounts/$ALICE" -H "Authorization: Bearer $BOB_TOKEN"
curl -fsS "$API_URL/accounts"   # id and name only
```

Account creation returns `201`, the account with a zero balance, and its token. Deposits return `200`, and transfers return `201`. Both money-moving endpoints require an `Idempotency-Key` of 8–64 letters, digits, underscores, or hyphens. While a key is retained, an identical replay returns the original status, balances, and transaction reference. Reusing the same key for a different payload on the same endpoint returns `409`. An insufficient balance or an exceeded balance limit returns `422`. Errors have `error` and `message` fields.

The transfer leaves Alice with 30,000 paise and Bob with 20,000. On a fresh database, the audit reports total deposits and balances of `"50000"`, a transfer ledger sum of `"0"`, zero mismatches, and `ok: true`. Audit totals are decimal strings to preserve exact values in JSON.

## Running the UI

Start the API with `npm start`, then in another terminal run `cd web && npm install && npm run dev` and open the printed URL (default `http://localhost:5173`). The UI keeps the token of each account it creates in `sessionStorage` for the life of the browser tab and sends it as the bearer header. It shows the token once, at creation. An account created elsewhere (for example with curl, or in another tab or browser) is listed by name, but the UI cannot act for it and shows "This account's token isn't available in this browser". Closing the tab discards the stored tokens. The dev server proxies `/api/*` to `http://127.0.0.1:3000`, so the browser makes no cross-origin calls. Run `npm run build` in `web/` to type-check and produce a static build in `web/dist`.

## Hosted database (Turso)

On Vercel every serverless instance used to have its own `/tmp` SQLite file, so balances and tokens differed between instances. The deployment is now meant to use one hosted Turso (libSQL) database shared by every instance. What has been observed so far: `npm run db:init`, run once by the user against a real Turso database with the two variables set, printed `Database schema is initialised and verified.`, so schema creation and verification through the remote client worked once. The deployed runtime has not been confirmed working end to end (see Troubleshooting the Vercel deployment and Not verified).

**Variables.** Set these two in Vercel as secrets, using your own values:

```sh
TURSO_DATABASE_URL=<your libsql:// database URL>
TURSO_AUTH_TOKEN=<your database auth token>
```

Never commit them, log them, or paste real values into documentation or chat. The code prints only generic messages and never the URL or token.

**Configuration rules.**

- `WALLET_DB` and `TURSO_DATABASE_URL` must not both be set; the server refuses to start, so a local run cannot be pointed at hosted data by accident.
- A remote URL needs `TURSO_AUTH_TOKEN`.
- On Vercel (`VERCEL` set), `TURSO_DATABASE_URL` is required. There is no `/tmp` fallback; a missing variable is a configuration error, and the deployed API answers `503` `database_busy` (the cause is only in the server log, and the log shows only an error name and code; see Troubleshooting the Vercel deployment).
- With neither Turso variable set, `WALLET_DB` or the default `wallet.db` is used, as in Run and test.

**Setup (you do these steps).**

1. Create a Turso database and an auth token for it.
2. Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in Vercel.
3. Before the first deploy or request, run `npm run db:init` once from your own shell with the same two variables set. It runs `scripts/db-init.ts`, creates the schema in one write batch, and verifies it. Running it again on an initialised database is a no-op. The server never initialises a remote database.
4. Do not run `db:init` in parallel. In a local test, two concurrent runs on one empty file failed with `SQLITE_BUSY` in about 4 of 40 trials. The schema was not corrupted and a re-run succeeds.

**Uninitialised database.** If the database has not been initialised, or its schema is not the expected one, the deployed API answers `503` with `database_busy` and writes nothing. That is the same response as an outage; only the server log tells them apart, and it records only an error name and code.

**Old demo data.** Accounts and tokens created in the earlier per-instance `/tmp` databases are discarded. Create accounts again; their old tokens will not work.

### Troubleshooting the Vercel deployment

These are observations from the first deployment of the hosted-database code, not guarantees.

- **What was seen.** The first deployment, made before the variables were available to it, answered every API request with `503` `database_busy`; the UI showed "Couldn't load accounts" and "Audit unavailable". The runtime log lines read `Database open failed: Error undefined`: an error named `Error` with no code. That is the shape of a configuration error (a missing or conflicting variable, or a missing token), not of a `LibsqlError`, which carries a code. The log does not print the message, so it cannot say which. Variables added in Vercel apply only to new deployments, so a redeploy is required.
- **Redeploy and promote.** Vercel's Redeploy dialog warned "Custom domains won't be assigned: auto-assignment is disabled". A redeployed build may therefore not take over the production domain until it is promoted: Deployments, the new row, Promote to Production. Check the "Current" badge to see which deployment serves the domain.
- **Authorization header.** It is forwarded correctly through Vercel's rewrite: a request with a garbage bearer got `401`, not the public list.

| Symptom | What to check |
| --- | --- |
| `503` `database_busy` on every request | Open Runtime Logs and look for `Database open failed:`. |
| Log shows name `Error` and no code | Configuration. Both variables set for the Production environment, no `WALLET_DB`, `TURSO_DATABASE_URL` starts with `libsql://` with no trailing dot or space, `TURSO_AUTH_TOKEN` present. Then redeploy. |
| Log shows a `LibsqlError` code | A database or network problem, not configuration. |
| `503` and `db:init` was never run | Run `npm run db:init` from your own shell with the same two variables. |
| Accounts or tokens disappear | Not explained; see Not verified. |
| Changed a variable and nothing changed | Redeploy, then promote the new deployment and check "Current". |

Never paste the URL or token into chat or issues. If a token was pasted anywhere, revoke it in Turso and create a new one.

## Deploying on Vercel (demo only)

`vercel.json` defines two services: `app` (the Express API, entry `src/server.ts`) and `web` (the Vite UI, root `web`, framework slug `vite`). Public rewrites send `/api/*` to `app` and everything else to `web`. There are no bindings, because the browser calls `/api` itself. Because of the catch-all rewrite, curl against the deployment must use the `/api` prefix (`API_URL=https://<your-deployment>/api`; see Try the API).

- **Routes.** The API serves its routes at both `/` and `/api`. Vercel keeps the original path, so `/api/accounts` is served as is; the local Vite dev proxy strips `/api` instead.
- **Startup.** When the `VERCEL` environment variable is set, `src/server.ts` default-exports a lazy app and does not listen. The first request opens and verifies the Turso database named by `TURSO_DATABASE_URL`; a failed open is not cached, so the next request tries again. See Hosted database (Turso) for the variables and the one-time `npm run db:init`.

**Warning: demo only.** The deployment is meant to use the hosted database, so balances should persist and all instances should share them, but that is not confirmed (see Not verified). It is still a demo and not safe for real money: production deployment is out of scope, deposits are trusted, there is no rate limiting, tokens sit in `sessionStorage`, and `GET /audit` and `GET /transfers/:reference` are open, so `/audit` is public on the internet. Every statement is a network round trip (the plan counts about 9 for a deposit and 13 for a transfer), so money movement is slower than locally and its throughput is limited by the single write lock; durability and latency on Turso are unmeasured.

**Not verified.** See the Not verified list below.

## Design decisions

- Amounts are positive integers in paise, capped at 100,000,000 per deposit or transfer. A balance is capped at 1,000,000,000 paise. Conditional updates enforce both the debit floor and the credit cap, with SQLite constraints as a backstop.
- Each deposit or transfer runs in one atomic write transaction on libSQL. Balance changes, the transaction reference, ledger entries, and the idempotency response commit together. Competing transfers cannot spend the same funds twice. An error before commit rolls back the entire change. The idempotency lookup and key insert are in the same transaction; if a concurrent request wins the key, the whole operation re-runs once and replays the winner's response.
- Write-ahead logging, full synchronization, and a busy timeout are local-file details only; they are not set for a remote database. On local files the busy timeout is 0 and the repository waits with an asynchronous retry (up to 3 attempts to open the transaction), because a native busy timeout would block the event loop; the earlier design used 5000.
- The server refuses to open a database with an unexpected schema rather than risk corrupting balances.

## Managing risk

Per-account bearer tokens protect balances, transaction history, and money movement: only the holder of an account's token can read it, deposit into it, or send from it. The service still trusts deposits: any holder of an account's token can mint money into that account, and nothing checks that a deposit reflects real funds. Balances live in one libSQL database: by default the local file `wallet.db` (or `WALLET_DB`), and in the Vercel demo the hosted Turso database named by `TURSO_DATABASE_URL`, whose durability is untested. This setup is still unsafe for autonomous agents that hold tokens, because nothing limits what a token holder can do within the wallet bounds.

> The API and database enforce the amount and balance bounds, no overdrafts, atomic money movement, idempotent retries, and per-account authorization of reads and money movement, so a buggy or manipulated caller cannot break those rules. They do not make deposits trustworthy, protect the open `GET /audit` and `GET /transfers/:reference` routes, or rate-limit callers.

Run locally, the server binds to loopback. Idempotency keys older than 24 hours are deleted at startup, after which they can be used again. Before production use, verify deposits through a trusted payment source, protect `/audit` and transaction lookups, and add the token handling listed under known limitations. The next change would be a backup and restore procedure with a tested recovery drill.

## Known limitations

- `GET /audit` and `GET /transfers/:reference` are open. Anyone with network access sees wallet-wide totals, and anyone with a reference sees that transfer's sender, recipient, and amount.
- Tokens have no expiry, rotation, or revocation, and the server has no rate limiting or lockout, so guessing is limited only by the 256-bit token size. A lost token makes its account unusable, and `POST /accounts` is not idempotent.
- The server speaks plain HTTP on loopback, so tokens are not encrypted in transit. The UI keeps tokens in `sessionStorage`, which any script running on the page can read.
- Deposits are trusted. Any holder of an account's token can add money to that account, up to the balance cap.
- For local files, SQLite's write-ahead log and full synchronization provide atomic recovery after abrupt process termination. They do not apply to a remote database. Tests cover injected failures and graceful reopen. Tests that kill child processes before or after commit are deferred.
- Account creation accepts malformed UTF-8 in names and stores replacement characters (`U+FFFD`).

## Not verified

- End-to-end API use against Turso from the deployment is not confirmed. Only `npm run db:init` has been observed to succeed against a real database (once).
- Unexplained: on an earlier deployment of the same code, for a period the API answered `200` and created accounts, but the accounts then disappeared, new accounts got id 1 again, and a token issued by one request was rejected with `401` by the next. This looked like per-instance state (the old `/tmp` design), but the cause was not established.
- Still unrun: everything else remote: `@libsql/client/web`, interactive transactions over HTTP, write serialisation, foreign keys and `CHECK` constraints on Turso, free-tier limits, and cold-start latency.
- The Vercel build and runtime after these changes, the `vite` framework slug, and the platform TypeScript check run through `buildCommand`.
- The idempotency race is only simulated in tests, not exercised across real instances.

## How I built it

I used a contract-first workflow in Codex. The planner wrote the plan and TypeScript contracts. After approval, Builder A owned the database and repository, and Builder B owned validation and errors. They worked in parallel in separate Git worktrees while the tester wrote integration tests from the contract. Builder C added the services, routes, and server after the A and B merges. The auditor checked the running API and its money invariants, and the reviewer inspected the code. Each role had a defined file scope, with approval before contract changes and manual gates before merges.
