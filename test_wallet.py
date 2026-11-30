from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest

from wallet import create_server


class TransferTest(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        server = self.enterContext(create_server(Path(directory) / "wallet.db", 0))
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.connection = HTTPConnection("127.0.0.1", server.server_port, timeout=5)
        self.addCleanup(self.connection.close)

        status, account = self.request("POST", "/accounts")
        self.assertEqual((status, account["balance"]), (201, 0))
        self.sender = account["id"]
        status, account = self.request("POST", "/accounts")
        self.assertEqual((status, account["balance"]), (201, 0))
        self.recipient = account["id"]
        status, account = self.request("POST", f"/accounts/{self.sender}/deposit", {"amount": 100})
        self.assertEqual((status, account), (200, {"id": self.sender, "balance": 100}))

    def request(self, method, path, payload=None):
        body = json.dumps(payload) if payload is not None else None
        self.connection.request(method, path, body, {"Content-Type": "application/json"})
        response = self.connection.getresponse()
        return response.status, json.loads(response.read())

    def assert_balances(self, sender_balance, recipient_balance):
        for account_id, expected in ((self.sender, sender_balance), (self.recipient, recipient_balance)):
            self.assertEqual(
                self.request("GET", f"/accounts/{account_id}"),
                (200, {"id": account_id, "balance": expected}),
            )

    def test_transfer_moves_money(self):
        result = self.request("POST", "/transfers", {"from": self.sender, "to": self.recipient, "amount": 35})
        self.assertEqual(result, (200, {"from_balance": 65, "to_balance": 35}))
        self.assert_balances(65, 35)

    def test_transfer_refuses_insufficient_funds(self):
        result = self.request("POST", "/transfers", {"from": self.sender, "to": self.recipient, "amount": 101})
        self.assertEqual(result, (409, {"error": "insufficient funds"}))
        self.assert_balances(100, 0)
