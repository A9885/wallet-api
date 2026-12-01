import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { afterAll, describe, expect, it } from 'vitest';
import type { TransferRequest } from '../src/contracts.ts';
import type { WriterMessage } from './fixtures/wal-writer.ts';
import {
  account, balance, bearer, createWallet, deposit, expectAudit, expectError, key, rows, snapshot, tempDir, TRANSFER_CREATED,
} from './support.ts';

const writerEntry = fileURLToPath(new URL('./fixtures/wal-writer.ts', import.meta.url));
type Wallet = Awaited<ReturnType<typeof createWallet>>;
type Writer = { child: ChildProcess; origin: string };
type PendingTransfer = { body: TransferRequest; idempotencyKey: string };

async function nextMessage<T extends WriterMessage['type']>(child: ChildProcess, type: T) {
  const controller = new AbortController();
  const options = { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]) };
  try {
    return await Promise.race([
      once(child, 'message', options).then(([message]) => {
        if (message?.type !== type) throw new Error(`Expected WAL writer message: ${type}`);
        return message as Extract<WriterMessage, { type: T }>;
      }),
      once(child, 'exit', options).then(([code, signal]) => {
        throw new Error(`WAL writer exited before ${type} (code ${code}, signal ${signal})`);
      }),
    ]);
  } finally {
    controller.abort();
  }
}

async function withWalWriters(run: (wallet: Wallet, writers: Writer[]) => Promise<void>) {
  const path = join(tempDir('wallet-writers-'), 'test.sqlite');
  const children: { child: ChildProcess; exited: Promise<void> }[] = [];
  let wallet: Wallet | undefined;
  try {
    wallet = await createWallet(undefined, path);
    expect(await rows(wallet.db, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
    const writers: Writer[] = [];
    for (let i = 0; i < 2; i++) {
      const child = fork(writerEntry, [path], {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      const exited = new Promise<void>(resolve => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
      children.push({ child, exited });
      const { origin } = await nextMessage(child, 'ready');
      writers.push({ child, origin });
    }
    await run(wallet, writers);
  } finally {
    try {
      await Promise.all(children.map(async ({ child, exited }) => {
        if (child.connected) child.disconnect();
        const forceExit = setTimeout(() => child.kill('SIGKILL'), 2_000);
        try {
          await exited;
        } finally {
          clearTimeout(forceExit);
        }
      }));
    } finally {
      wallet?.db.close();
    }
  }
}

/**
 * A 503 `database_busy` is the documented answer when BEGIN stays busy after the repository's 3 attempts (separate
 * clients cannot share the per-client queue). The money must not have moved; the client retries with the SAME key.
 */
const observed = { busy503: 0, requests: 0 };
async function sendWithRetry(origin: string, body: TransferRequest, idempotencyKey: string) {
  for (let attempt = 0; attempt < 25; attempt++) {
    observed.requests++;
    const response = await fetch(`${origin}/transfers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, Authorization: bearer(body.from),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const result = { status: response.status, body: await response.json() };
    if (result.status !== 503) return result;
    expectError(result.body, 'database_busy');
    observed.busy503++;
    await new Promise(resolve => setTimeout(resolve, 20 + Math.random() * 80));
  }
  throw new Error('Request still 503 database_busy after 25 retries with the same key');
}

async function raceTransfers(wallet: Wallet, writers: Writer[], transfers: PendingTransfer[]) {
  // A third client holds the write lock (BEGIN IMMEDIATE) until both writers have seen it.
  const locker = createClient({ url: wallet.url, intMode: 'number', timeout: 0 });
  const lock = await locker.transaction('write');
  const contention = Promise.all(writers.map(({ child }) => nextMessage(child, 'contention')));
  const responses = Promise.all(transfers.map(({ body, idempotencyKey }, i) =>
    sendWithRetry(writers[i % writers.length].origin, body, idempotencyKey)));

  try {
    const seen = await Promise.race([
      contention,
      responses.then(() => { throw new Error('Transfers completed without observing the writer lock'); }),
    ]);
    expect(seen.map(message => message.blocked)).toEqual([true, true]);
  } finally {
    await lock.rollback();
    lock.close();
    locker.close();
  }
  return responses;
}

afterAll(() => {
  console.info(`wal-concurrency: ${observed.busy503} of ${observed.requests} HTTP attempts were 503 database_busy (retried with the same key)`);
});

describe('concurrent transfers across independent WAL writers', () => {
  it('allows exactly five of ten simultaneous ₹100 transfers from a ₹500 wallet', async () => {
    await withWalWriters(async (wallet, writers) => {
      const { id: from } = await account(wallet.api);
      await deposit(wallet.api, from, 50_000);
      const recipients: number[] = [];
      for (let i = 0; i < 10; i++) recipients.push((await account(wallet.api)).id);
      const before = await snapshot(wallet.db);

      const results = await raceTransfers(wallet, writers, recipients.map(to => ({
        body: { from, to, amount: 10_000 },
        idempotencyKey: key(),
      })));

      expect(results.map(result => result.status).sort()).toEqual([
        ...Array<number>(5).fill(TRANSFER_CREATED), ...Array<number>(5).fill(422),
      ]);
      expect(await balance(wallet.api, from)).toBe(0);
      const recipientBalances = await Promise.all(recipients.map(id => balance(wallet.api, id)));
      for (const [i, result] of results.entries()) {
        if (result.status === 422) expectError(result.body, 'insufficient_funds');
        expect(recipientBalances[i]).toBe(result.status === TRANSFER_CREATED ? 10_000 : 0);
      }
      const after = await snapshot(wallet.db);
      expect(after.transfers).toHaveLength(before.transfers.length + 5);
      expect(after.ledger).toHaveLength(before.ledger.length + 10);
      expect(after.keys).toHaveLength(before.keys.length + 5);
      await expectAudit(wallet, 50_000);
    });
  });

  it('commits one transfer for ten simultaneous same-key requests', async () => {
    await withWalWriters(async (wallet, writers) => {
      const { id: from } = await account(wallet.api);
      const { id: to } = await account(wallet.api);
      await deposit(wallet.api, from, 50_000);
      const before = await snapshot(wallet.db);
      const idempotencyKey = key();
      const body = { from, to, amount: 10_000 };

      const results = await raceTransfers(wallet, writers, Array.from({ length: 10 }, () => ({
        body,
        idempotencyKey,
      })));

      const first = results[0];
      expect(first.body).toEqual({
        transaction_id: expect.stringMatching(/^TXN-/), from_balance: 40_000, to_balance: 10_000,
      });
      for (const result of results) expect(result).toEqual({ status: TRANSFER_CREATED, body: first.body });
      const after = await snapshot(wallet.db);
      expect(after.transfers).toHaveLength(before.transfers.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      expect(after.keys).toHaveLength(before.keys.length + 1);
      expect(await balance(wallet.api, from)).toBe(40_000);
      expect(await balance(wallet.api, to)).toBe(10_000);
      await expectAudit(wallet, 50_000);
    });
  });
});
