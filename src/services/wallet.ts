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
} from '../contracts.ts';
import { BalanceLimitError, ConflictError, InsufficientFundsError, NotFoundError } from '../errors.ts';

export function createWalletService(repository: Repository, { crashSimulationHook }: AppOptions = {}) {
  function requireAccount(id: AccountId) {
    const account = repository.getAccount(id);
    if (account === undefined) {
      throw new NotFoundError('Account not found');
    }
    return account;
  }

  function runMutation(
    key: string,
    endpoint: IdempotencyEndpoint,
    body: DepositRequest | TransferRequest,
    type: CrashSimulationEvent['type'],
    mutate: (createdAt: string) => StoredMutationResponse,
  ): StoredMutationResponse {
    const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const { response, replayed } = repository.runInTransaction(() => {
      const stored = repository.findIdempotency(key, endpoint);
      if (stored !== undefined) {
        if (stored.fingerprint !== fingerprint) {
          throw new ConflictError('Idempotency key was already used with another request');
        }
        return { response: JSON.parse(stored.response_json) as StoredMutationResponse, replayed: true };
      }

      const createdAt = new Date().toISOString();
      const response = mutate(createdAt);
      repository.saveIdempotency({
        key,
        endpoint,
        fingerprint,
        response_json: JSON.stringify(response),
        created_at: createdAt,
      });
      crashSimulationHook?.({ phase: 'after-idempotency-save', type, transaction_id: response.body.transaction_id });
      return { response, replayed: false };
    });

    if (!replayed) {
      crashSimulationHook?.({
        phase: 'after-commit-before-response',
        type,
        transaction_id: response.body.transaction_id,
      });
    }
    return response;
  }

  function deposit(
    accountId: AccountId,
    amount: number,
    key: string,
    body: DepositRequest,
  ): StoredMutationResponse {
    if (amount !== body.amount) throw new Error('Deposit arguments must match the validated body');

    return runMutation(key, `POST /accounts/${accountId}/deposit`, { amount }, 'DEPOSIT', createdAt => {
      requireAccount(accountId);
      const transactionId: TransactionId = `TXN-${ulid()}`;
      repository.insertTransfer({
        transaction_id: transactionId, type: 'DEPOSIT', from_id: null, to_id: accountId,
        amount_paise: amount, created_at: createdAt,
      });
      crashSimulationHook?.({ phase: 'before-deposit-credit', type: 'DEPOSIT', transaction_id: transactionId });
      if (!repository.applyMovement(accountId, amount, transactionId)) {
        throw new BalanceLimitError('Account balance limit exceeded');
      }

      return {
        status: 200,
        body: { id: accountId, balance: requireAccount(accountId).balance_paise, transaction_id: transactionId },
      };
    });
  }

  function transfer(
    from: AccountId,
    to: AccountId,
    amount: number,
    key: string,
    body: TransferRequest,
  ): StoredMutationResponse {
    if (from !== body.from || to !== body.to || amount !== body.amount) {
      throw new Error('Transfer arguments must match the validated body');
    }

    return runMutation(key, 'POST /transfers', { from, to, amount }, 'TRANSFER', createdAt => {
      requireAccount(from);
      requireAccount(to);
      const transactionId: TransactionId = `TXN-${ulid()}`;
      repository.insertTransfer({
        transaction_id: transactionId, type: 'TRANSFER', from_id: from, to_id: to,
        amount_paise: amount, created_at: createdAt,
      });
      if (!repository.applyMovement(from, -amount, transactionId)) {
        throw new InsufficientFundsError('Insufficient funds');
      }
      crashSimulationHook?.({ phase: 'after-first-movement', type: 'TRANSFER', transaction_id: transactionId });
      if (!repository.applyMovement(to, amount, transactionId)) {
        throw new BalanceLimitError('Account balance limit exceeded');
      }

      return {
        status: 201,
        body: {
          from_balance: requireAccount(from).balance_paise,
          to_balance: requireAccount(to).balance_paise,
          transaction_id: transactionId,
        },
      };
    });
  }

  return { deposit, transfer };
}
