import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from '../../app.ts';
import { openDb } from '../../db.ts';
import { generateToken, hashToken } from '../../validation/auth.ts';
import { createRepository } from '../index.ts';

it('reports a misdirected deposit even when balances and ledger totals reconcile', async () => {
  const db = openDb(':memory:');
  try {
    const repository = createRepository(db);
    const createdAt = '2026-01-01T00:00:00.000Z';
    const token = generateToken();
    const recipient = repository.createAccount('Recipient', createdAt, hashToken(token));
    const other = repository.createAccount('Other', createdAt, 'b'.repeat(64));
    const api = request(createApp(db));
    const deposit = await api.post(`/accounts/${recipient.id}/deposit`)
      .set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'test-deposit-key').send({ amount: 100 }).expect(200);

    db.transaction(() => {
      const balance = db.prepare('UPDATE accounts SET balance_paise = ? WHERE id = ?');
      balance.run(0, recipient.id);
      balance.run(100, other.id);
      db.prepare('UPDATE ledger_entries SET account_id = ? WHERE transaction_id = ?')
        .run(other.id, deposit.body.transaction_id);
    }).immediate();

    const audit = await api.get('/audit').expect(200);
    expect(audit.body).toEqual({
      total_balance_paise: '100',
      total_deposited_paise: '100',
      transfer_ledger_sum_paise: '0',
      transfer_ledger_mismatch_count: 1,
      account_balance_mismatch_count: 0,
      negative_balance_count: 0,
      ok: false,
    });
  } finally {
    db.close();
  }
});
