import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import type {
  AccountId,
  AppOptions,
  CrashSimulationEvent,
  DepositRequest,
  IdempotencyEndpoint,
  Repository,
  StoredMutationResponse,
  TransactionId,
  TransferRequest,
  TxRepository,
} from '../contracts.ts';
import { IdempotencyRaceError } from '../repository/index.ts';
import { BalanceLimitError, ConflictError, InsufficientFundsError, NotFoundError } from '../errors.ts';

export function createWalletService(repository: Repository, { crashSimulationHook }: AppOptions = {}) {
  async function requireAccount(tx: TxRepository, id: AccountId) {
    const account = await tx.getAccount(id);
    if (account === undefined) {
      throw new NotFoundError('Account not found');
    }
    return account;
  }

  async function runOnce(
    key: string,
    endpoint: IdempotencyEndpoint,
    body: DepositRequest | TransferRequest,
    type: CrashSimulationEvent['type'],
    mutate: (tx: TxRepository, createdAt: string) => Promise<StoredMutationResponse>,
  ): Promise<StoredMutationResponse> {
    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const { response, replayed } = await repository.transaction(async tx => {
      const stored = await tx.findIdempotency(key, endpoint);
      if (stored !== undefined) {
        if (stored.fingerprint !== fingerprint) {
          throw new ConflictError('Idempotency key was already used with another request');
        }
        return { response: JSON.parse(stored.response_json) as StoredMutationResponse, replayed: true };
      }

      const createdAt = new Date().toISOString();
      const response = await mutate(tx, createdAt);
      await tx.saveIdempotency({
        key,
        endpoint,
        fingerprint,
        response_json: JSON.stringify(response),
        created_at: createdAt,
      });
      await crashSimulationHook?.({ phase: 'after-idempotency-save', type, transaction_id: response.body.transaction_id });
      return { response, replayed: false };
    });

    if (!replayed) {
      await crashSimulationHook?.({
        phase: 'after-commit-before-response',
        type,
        transaction_id: response.body.transaction_id,
      });
    }
    return response;
  }

  // A concurrent request committed the same key first: the whole transaction rolled back. Re-run it
  // exactly once (it then replays the winner's response); a second race propagates as an error.
  async function runMutation(...args: Parameters<typeof runOnce>): Promise<StoredMutationResponse> {
    try {
      return await runOnce(...args);
    } catch (error) {
      if (!(error instanceof IdempotencyRaceError)) throw error;
      return runOnce(...args);
    }
  }

  async function deposit(
    accountId: AccountId,
    amount: number,
    key: string,
    body: DepositRequest,
  ): Promise<StoredMutationResponse> {
    if (amount !== body.amount) throw new Error('Deposit arguments must match the validated body');

    return runMutation(key, `POST /accounts/${accountId}/deposit`, { amount }, 'DEPOSIT', async (tx, createdAt) => {
      await requireAccount(tx, accountId);
      const transactionId: TransactionId = `TXN-${ulid()}`;
      await tx.insertTransfer({
        transaction_id: transactionId, type: 'DEPOSIT', from_id: null, to_id: accountId,
        amount_paise: amount, created_at: createdAt,
      });
      await crashSimulationHook?.({ phase: 'before-deposit-credit', type: 'DEPOSIT', transaction_id: transactionId });
      if (!await tx.applyMovement(accountId, amount, transactionId)) {
        throw new BalanceLimitError('Account balance limit exceeded');
      }

      return {
        status: 200,
        body: { id: accountId, balance: (await requireAccount(tx, accountId)).balance_paise, transaction_id: transactionId },
      };
    });
  }

  async function transfer(
    from: AccountId,
    to: AccountId,
    amount: number,
    key: string,
    body: TransferRequest,
  ): Promise<StoredMutationResponse> {
    if (from !== body.from || to !== body.to || amount !== body.amount) {
      throw new Error('Transfer arguments must match the validated body');
    }

    return runMutation(key, 'POST /transfers', { from, to, amount }, 'TRANSFER', async (tx, createdAt) => {
      await requireAccount(tx, from);
      await requireAccount(tx, to);
      const transactionId: TransactionId = `TXN-${ulid()}`;
      await tx.insertTransfer({
        transaction_id: transactionId, type: 'TRANSFER', from_id: from, to_id: to,
        amount_paise: amount, created_at: createdAt,
      });
      if (!await tx.applyMovement(from, -amount, transactionId)) {
        throw new InsufficientFundsError('Insufficient funds');
      }
      await crashSimulationHook?.({ phase: 'after-first-movement', type: 'TRANSFER', transaction_id: transactionId });
      if (!await tx.applyMovement(to, amount, transactionId)) {
        throw new BalanceLimitError('Account balance limit exceeded');
      }

      return {
        status: 201,
        body: {
          from_balance: (await requireAccount(tx, from)).balance_paise,
          to_balance: (await requireAccount(tx, to)).balance_paise,
          transaction_id: transactionId,
        },
      };
    });
  }

  return { deposit, transfer };
}
