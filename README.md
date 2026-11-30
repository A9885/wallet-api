# Wallet API

A local TypeScript and SQLite API for depositing and transferring money in integer paise.

## Run and test

Use Node.js 24 and run `npm install && npm start`. The API listens on `127.0.0.1:3000` by default. Set `PORT` to use another port and `WALLET_DB` to select another database file, for example `WALLET_DB=/tmp/demo-wallet.db npm start`. The default path is `wallet.db` in the working directory. SQLite creates a new database if the file is absent.

Run `npm test` for the Vitest suite. It currently runs 98 tests in 10 files (including 8 for the `npm run verify` script). Tests use in-memory databases or temporary files and cover validation, idempotent retries, concurrent transfers, rollback after an injected failure, and restart persistence.

## Try the API

Run this sequence in a second terminal. It creates two accounts, deposits 50,000 paise, transfers 20,000 paise, and retries that transfer with the same key. The example uses Node.js to extract fields from JSON and generate unique keys.

```sh
API_URL="${API_URL:-http://127.0.0.1:3000}"
json_field() {
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[process.argv[1]]' "$1"
}

ALICE=$(curl -fsS "$API_URL/accounts" -H 'Content-Type: application/json' \
  -d '{"name":"Alice"}' | json_field id)
BOB=$(curl -fsS "$API_URL/accounts" -H 'Content-Type: application/json' \
  -d '{"name":"Bob"}' | json_field id)

DEPOSIT_KEY=$(node -p 'crypto.randomUUID()')
curl -fsS "$API_URL/accounts/$ALICE/deposit" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $DEPOSIT_KEY" -d '{"amount":50000}'

TRANSFER_KEY=$(node -p 'crypto.randomUUID()')
BODY=$(printf '{"from":%s,"to":%s,"amount":20000}' "$ALICE" "$BOB")
TRANSFER=$(curl -fsS "$API_URL/transfers" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $TRANSFER_KEY" -d "$BODY")
printf '%s\n' "$TRANSFER"
curl -fsS "$API_URL/transfers" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $TRANSFER_KEY" -d "$BODY"

REFERENCE=$(printf '%s' "$TRANSFER" | json_field transaction_id)
curl -fsS "$API_URL/accounts/$ALICE"
curl -fsS "$API_URL/transfers/$REFERENCE"
curl -fsS "$API_URL/audit"
```

Account creation returns `201` and a zero balance. Deposits return `200`, and transfers return `201`. Both money-moving endpoints require an `Idempotency-Key` of 8–64 letters, digits, underscores, or hyphens. While a key is retained, an identical replay returns the original status, balances, and transaction reference. Reusing the same key for a different payload on the same endpoint returns `409`. An insufficient balance or an exceeded balance limit returns `422`. Errors have `error` and `message` fields.

The transfer leaves Alice with 30,000 paise and Bob with 20,000. On a fresh database, the audit reports total deposits and balances of `"50000"`, a transfer ledger sum of `"0"`, zero mismatches, and `ok: true`. Audit totals are decimal strings to preserve exact values in JSON.

## Running the UI

Start the API with `npm start`, then in another terminal run `cd web && npm install && npm run dev` and open the printed URL (default `http://localhost:5173`). The UI is a local demo with no login; any account can be selected. The dev server proxies `/api/*` to `http://127.0.0.1:3000`, so the browser makes no cross-origin calls. Run `npm run build` in `web/` to type-check and produce a static build in `web/dist`.

## Design decisions

- Amounts are positive integers in paise, capped at 100,000,000 per deposit or transfer. A balance is capped at 1,000,000,000 paise. Conditional updates enforce both the debit floor and the credit cap, with SQLite constraints as a backstop.
- `BEGIN IMMEDIATE` serializes writes. Balance changes, the transaction reference, ledger entries, and the idempotency response commit together. Competing transfers cannot spend the same funds twice. An error before commit rolls back the entire change.
- SQLite uses write-ahead logging and full synchronization. The server refuses to open a database with an unexpected schema rather than risk corrupting balances.

## Managing risk

The service has no authentication or authorization. It trusts callers to submit deposits that reflect real funds and stores balances in a single local SQLite database file. This setup is unsafe for autonomous agents as-is.

> Every safety rule is enforced by the API and database, so a buggy or manipulated caller – human or AI agent – cannot bypass it.

The server binds to loopback. Idempotency keys older than 24 hours are deleted at startup, after which they can be used again. Before production use, add authentication, enforce access to individual accounts, and verify deposits through a trusted payment source. The next change would be a backup and restore procedure with a tested recovery drill.

## Known limitations

- SQLite's write-ahead log and full synchronization provide atomic recovery after abrupt process termination. Tests cover injected failures and graceful reopen. Tests that kill child processes before or after commit are deferred.
- Account creation accepts malformed UTF-8 in names and stores replacement characters (`U+FFFD`).

## How I built it

I used a contract-first workflow in Codex. The planner wrote the plan and TypeScript contracts. After approval, Builder A owned the database and repository, and Builder B owned validation and errors. They worked in parallel in separate Git worktrees while the tester wrote integration tests from the contract. Builder C added the services, routes, and server after the A and B merges. The auditor checked the running API and its money invariants, and the reviewer inspected the code. Each role had a defined file scope, with approval before contract changes and manual gates before merges.
