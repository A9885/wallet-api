# Wallet API

Run `python3 wallet.py` with Python 3.11 or later. Open `http://127.0.0.1:8000/` for the endpoint list. Balances are saved in `wallet.db`. Run tests with `python3 -m unittest`.

| Request | JSON body | Success |
| --- | --- | --- |
| `POST /accounts` | | `201` with `id` and `balance` |
| `POST /accounts/{id}/deposit` | `{"amount": 100}` | `200` with `id` and `balance` |
| `POST /transfers` | `{"from": 1, "to": 2, "amount": 35}` | `200` with `from_balance` and `to_balance` |
| `GET /accounts/{id}` | | `200` with `id` and `balance` |

Amounts are positive integers in paise. New accounts start at zero. Errors return a JSON `error` message. Invalid input returns `400`, missing accounts return `404`, and insufficient funds or a balance above the signed 64-bit limit returns `409`.

Transfers acquire SQLite's write lock before reading balances and commit both updates together. The database also checks that balances are non-negative integers.

Implemented the four endpoints, two HTTP tests, and restart persistence. With more time, I’d add idempotency keys tied to the request body so clients can safely retry after a timeout.

## Codex roles

In a Codex chat opened in this repository, use `Act as the <role> role` to select a role.

| Role | Rules |
| --- | --- |
| `planner` | Writes only `plan.md`. Never writes code. |
| `builder` | Writes only `src/` and `package.json`. Follows `plan.md` exactly, one layer at a time. |
| `tester` | Writes only `tests/`. Never edits `src/` or weakens, skips, or deletes a test. |
| `auditor` | Read-only on code. Runs tests and calls `GET /audit`, then reports PASS or FAIL with evidence for each invariant below. |
| `reviewer` | Read-only. Lists issues by severity against these rules and changes nothing. |
| `ui-builder` | Runs only on `feature/ui`. Writes only `web/` and never edits `src/` or `tests/`. |

The auditor verifies that total money equals total deposited, ledger entries sum to zero, no balances are negative, and each idempotency key produced at most one transfer.

### Full-stack scope on `feature/ui`

- Build the frontend in `web/` with React, Vite, and TypeScript. The frontend accesses the wallet through the API only.
- Convert rupees to integer paise before sending amounts to the API. For each UI transfer, send a fresh `Idempotency-Key` from `crypto.randomUUID()`.
- `GET /audit` returns totals, the ledger sum, the negative balance count, and a boolean `ok`.
