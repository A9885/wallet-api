import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TransferRequest } from '../src/contracts.ts';
import type { WriterMessage } from './fixtures/wal-writer.ts';
import {
  account, balance, bearer, createWallet, deposit, expectAudit, expectError, key, snapshot, TRANSFER_CREATED,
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
  const directory = mkdtempSync(join(tmpdir(), 'wallet-writers-'));
  const path = join(directory, 'test.sqlite');
  const children: { child: ChildProcess; exited: Promise<void> }[] = [];
  let wallet: Wallet | undefined;
  try {
    wallet = await createWallet(undefined, path);
    expect(wallet.db.pragma('journal_mode', { simple: true })).toBe('wal');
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
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

async function raceTransfers(wallet: Wallet, writers: Writer[], transfers: PendingTransfer[]) {
  wallet.db.exec('BEGIN IMMEDIATE');
  const contention = Promise.all(writers.map(({ child }) => nextMessage(child, 'contention')));
  const responses = Promise.all(transfers.map(async ({ body, idempotencyKey }, i) => {
    const { origin } = writers[i % writers.length];
    const response = await fetch(`${origin}/transfers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey, Authorization: bearer(body.from),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, body: await response.json() };
  }));

  try {
    const observed = await Promise.race([
      contention,
      responses.then(() => { throw new Error('Transfers completed without observing the writer lock'); }),
    ]);
    expect(observed.map(message => message.blocked)).toEqual([true, true]);
  } finally {
    wallet.db.exec('ROLLBACK');
  }
  return responses;
}

describe('concurrent transfers across independent WAL writers', () => {
  it('allows exactly five of ten simultaneous ₹100 transfers from a ₹500 wallet', async () => {
    await withWalWriters(async (wallet, writers) => {
      const { id: from } = await account(wallet.api);
      await deposit(wallet.api, from, 50_000);
      const recipients: number[] = [];
      for (let i = 0; i < 10; i++) recipients.push((await account(wallet.api)).id);
      const before = snapshot(wallet.db);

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
      const after = snapshot(wallet.db);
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
      const before = snapshot(wallet.db);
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
      const after = snapshot(wallet.db);
      expect(after.transfers).toHaveLength(before.transfers.length + 1);
      expect(after.ledger).toHaveLength(before.ledger.length + 2);
      expect(after.keys).toHaveLength(before.keys.length + 1);
      expect(await balance(wallet.api, from)).toBe(40_000);
      expect(await balance(wallet.api, to)).toBe(10_000);
      await expectAudit(wallet, 50_000);
    });
  });
});
