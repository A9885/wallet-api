import argparse
from contextlib import closing
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
import sqlite3


MAX_INTEGER = 2**63 - 1
ACCOUNT_PATH = re.compile(r"/accounts/([1-9][0-9]{0,18})(/deposit)?")


class APIError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def positive_integer(value, field):
    if type(value) is not int or not 1 <= value <= MAX_INTEGER:
        raise APIError(400, f"{field} must be a positive 64-bit integer")
    return value


def balance(db, account_id):
    row = db.execute("SELECT balance FROM accounts WHERE id = ?", (account_id,)).fetchone()
    if row is None:
        raise APIError(404, "account not found")
    return row[0]


def credit(db, account_id, current_balance, amount):
    updated_balance = current_balance + amount
    if updated_balance > MAX_INTEGER:
        raise APIError(409, "balance limit exceeded")
    db.execute("UPDATE accounts SET balance = ? WHERE id = ?", (updated_balance, account_id))
    return updated_balance


class WalletHandler(BaseHTTPRequestHandler):
    def __init__(self, *args, database, **kwargs):
        self.database = database
        super().__init__(*args, **kwargs)

    def do_GET(self):
        self.respond()

    def do_POST(self):
        self.respond()

    def respond(self):
        try:
            status, payload = self.dispatch()
        except APIError as error:
            status, payload = error.status, {"error": str(error)}
        except sqlite3.OperationalError as error:
            if error.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
            status, payload = 503, {"error": "database busy"}
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_payload(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 4096:
                raise ValueError
            body = self.rfile.read(size)
            if len(body) != size:
                raise ValueError
            payload = json.loads(body)
        except (ValueError, RecursionError):
            raise APIError(400, "expected a JSON object of at most 4096 bytes") from None
        if not isinstance(payload, dict):
            raise APIError(400, "expected a JSON object")
        return payload

    def dispatch(self):
        path = self.path.partition("?")[0]
        if self.command == "GET" and path == "/":
            return 200, {"endpoints": [
                "POST /accounts",
                "POST /accounts/{id}/deposit",
                "POST /transfers",
                "GET /accounts/{id}",
            ]}

        if self.command == "POST" and path == "/accounts":
            with closing(sqlite3.connect(self.database)) as db, db:
                account_id = db.execute("INSERT INTO accounts DEFAULT VALUES").lastrowid
            return 201, {"id": account_id, "balance": 0}

        if self.command == "POST" and path == "/transfers":
            payload = self.read_payload()
            sender = positive_integer(payload.get("from"), "from")
            recipient = positive_integer(payload.get("to"), "to")
            amount = positive_integer(payload.get("amount"), "amount")
            if sender == recipient:
                raise APIError(400, "transfer requires two distinct accounts")
            with closing(sqlite3.connect(self.database)) as db, db:
                db.execute("BEGIN IMMEDIATE")
                sender_balance = balance(db, sender)
                recipient_balance = balance(db, recipient)
                if sender_balance < amount:
                    raise APIError(409, "insufficient funds")
                sender_balance -= amount
                db.execute("UPDATE accounts SET balance = ? WHERE id = ?", (sender_balance, sender))
                recipient_balance = credit(db, recipient, recipient_balance, amount)
            return 200, {"from_balance": sender_balance, "to_balance": recipient_balance}

        match = ACCOUNT_PATH.fullmatch(path)
        if match:
            account_id = int(match[1])
            if account_id > MAX_INTEGER:
                raise APIError(404, "account not found")
            if self.command == "GET" and not match[2]:
                with closing(sqlite3.connect(self.database)) as db:
                    return 200, {"id": account_id, "balance": balance(db, account_id)}
            if self.command == "POST" and match[2]:
                amount = positive_integer(self.read_payload().get("amount"), "amount")
                with closing(sqlite3.connect(self.database)) as db, db:
                    db.execute("BEGIN IMMEDIATE")
                    updated_balance = credit(db, account_id, balance(db, account_id), amount)
                return 200, {"id": account_id, "balance": updated_balance}

        raise APIError(404, "route not found")


def create_server(database, port):
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("""
            CREATE TABLE IF NOT EXISTS accounts (
                id INTEGER PRIMARY KEY,
                balance INTEGER NOT NULL DEFAULT 0
                    CHECK (typeof(balance) = 'integer' AND balance >= 0)
            )
        """)
    return ThreadingHTTPServer(("127.0.0.1", port), partial(WalletHandler, database=database))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the wallet API")
    parser.add_argument("--db", default="wallet.db")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    with create_server(args.db, args.port) as server:
        print(f"Wallet API listening at http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
