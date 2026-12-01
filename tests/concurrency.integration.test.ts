import { describe, expect, it } from 'vitest';
import {
  account, balance, createWallet, deposit, expectAudit, expectError, key, listen, snapshot, TRANSFER_CREATED,
} from './support.ts';

describe('concurrent transfers over real HTTP', () => {
  it('conserves ₹10,000 across 50 simultaneous seeded random transfers', async () => {
    const wallet = await createWallet();
    const ids: number[] = [];
    for (let index = 0; index < 10; index++) {
      const { id } = await account(wallet.api);
      ids.push(id);
      await deposit(wallet.api, id, 100_000);
    }

    let seed = 48611;
    const randomInt = (max: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor(seed / 0x1_0000_0000 * max);
    };
    const requests = Array.from({ length: 50 }, () => {
      const sender = randomInt(ids.length);
      const recipient = (sender + 1 + randomInt(ids.length - 1)) % ids.length;
      return { from: ids[sender], to: ids[recipient], amount: 1 + randomInt(50_000) };
    });

    const http = await listen(wallet);
    try {
      const results = await Promise.all(requests.map(body => http.transfer(body)));
      expect(results).toHaveLength(50);
      const successes = results.filter(result => result.status === TRANSFER_CREATED);
      expect(successes.length).toBeGreaterThan(0);
      for (const result of results) {
        if (result.status !== TRANSFER_CREATED) {
          expect(result.status).toBe(422);
          expectError(result.body, 'insufficient_funds');
        }
      }
      const balances = await Promise.all(ids.map(id => balance(wallet.api, id)));
      expect(balances.reduce((total, value) => total + value, 0)).toBe(1_000_000);
      expect(balances.every(value => value >= 0)).toBe(true);
      await expectAudit(wallet, 1_000_000);
    } finally {
      await http.close();
    }
  });

  it('accepts exactly five of ten simultaneous ₹100 transfers from a ₹500 wallet', async () => {
    const wallet = await createWallet();
    const { id: sender } = await account(wallet.api);
    await deposit(wallet.api, sender, 50_000);
    const recipients: number[] = [];
    for (let index = 0; index < 10; index++) {
      recipients.push((await account(wallet.api)).id);
    }

    const http = await listen(wallet);
    try {
      const results = await Promise.all(recipients.map(to => http.transfer({ from: sender, to, amount: 10_000 })));
      expect(results.map(result => result.status).sort()).toEqual([
        ...Array<number>(5).fill(TRANSFER_CREATED), ...Array<number>(5).fill(422),
      ]);
      expect(await balance(wallet.api, sender)).toBe(0);
      const recipientBalances = await Promise.all(recipients.map(id => balance(wallet.api, id)));
      for (const [index, result] of results.entries()) {
        if (result.status === 422) expectError(result.body, 'insufficient_funds');
        expect(recipientBalances[index]).toBe(result.status === TRANSFER_CREATED ? 10_000 : 0);
      }
      await expectAudit(wallet, 50_000);
    } finally {
      await http.close();
    }
  });

  it('commits one transfer for ten simultaneous requests with the same key', async () => {
    const wallet = await createWallet();
    const { id: from } = await account(wallet.api);
    const { id: to } = await account(wallet.api);
    await deposit(wallet.api, from, 50_000);
    const before = await snapshot(wallet.db);
    const idempotencyKey = key();
    const http = await listen(wallet);
    try {
      const body = { from, to, amount: 10_000 };
      const results = await Promise.all(Array.from({ length: 10 }, () => http.transfer(body, idempotencyKey)));
      const first = results[0];
      expect(first.body).toEqual({
        transaction_id: expect.stringMatching(/^TXN-/), from_balance: 40_000, to_balance: 10_000,
      });
      for (const result of results) {
        expect(result).toEqual({ status: TRANSFER_CREATED, body: first.body });
      }
      const after = await snapshot(wallet.db);
      expect(after.transfers).toHaveLength(before.transfers.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      expect(after.keys).toHaveLength(before.keys.length + 1);
      expect(await balance(wallet.api, from)).toBe(40_000);
      expect(await balance(wallet.api, to)).toBe(10_000);
      await expectAudit(wallet, 50_000);
    } finally {
      await http.close();
    }
  });
});
