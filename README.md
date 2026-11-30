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
