import type { IncomingMessage, ServerResponse } from 'node:http';
import express, { Router, type Request } from 'express';
import type { AccountReadRepository, AccountRecord, AccountResponse, AccountTransferResponse, AppOptions, AuditResponse, CreateAccountResponse, ListAccountsResponse, TransactionResponse } from '../contracts.ts';
import { NotFoundError, UnsupportedMediaTypeError } from '../errors.ts';
import { createWalletService } from '../services/wallet.ts';
import { assertOwner, generateToken, hashToken, optionalAuth, requireAuth } from '../validation/auth.ts';
import {
  validateAccountId,
  validateCreateAccountBody,
  validateDepositBody,
  validateIdempotencyKey,
  validateTransactionId,
  validateTransferBody,
} from '../validation/index.ts';

const jsonBodies = new WeakMap<IncomingMessage, { bytes: Buffer; encoding: string }>();

export function captureJsonBody(request: IncomingMessage, _response: ServerResponse, bytes: Buffer, encoding: string): void {
  jsonBodies.set(request, { bytes, encoding });
}

function jsonBody(request: Request): Uint8Array {
  const hasBody = request.headers['transfer-encoding'] !== undefined
    || Number(request.headers['content-length']) > 0;
  const body = jsonBodies.get(request);

  if (hasBody && !request.is('application/json')) {
    throw new UnsupportedMediaTypeError('Request body must be JSON');
  }
  if (body !== undefined && body.encoding !== 'utf-8') {
    throw new UnsupportedMediaTypeError('JSON request body must use UTF-8');
  }
  return body?.bytes ?? new Uint8Array();
}

function idempotencyKey(request: Request): string {
  const values = request.headersDistinct['idempotency-key'];
  return validateIdempotencyKey(values?.length === 1 ? values[0] : undefined);
}

function accountResponse({ id, name, balance_paise, created_at }: AccountRecord): AccountResponse {
  return { id, name, balance: balance_paise, created_at };
}

export function createRoutes(repository: AccountReadRepository, options?: AppOptions): Router {
  const router = Router();
  const wallet = createWalletService(repository, options);
  const auth = requireAuth(repository);
  // Parsed per route, after auth, so a bad token is a 401 even with a malformed body.
  const parseJson = express.json({ limit: '10kb', verify: captureJsonBody });

  router.post('/accounts', parseJson, async (request, response) => {
    jsonBody(request);
    const { name } = validateCreateAccountBody(request.body);
    const token = generateToken();
    const account = await repository.createAccount(name ?? null, new Date().toISOString(), hashToken(token));
    response.status(201).json({ account: accountResponse(account), token } satisfies CreateAccountResponse);
  });

  router.post('/accounts/:id/deposit', auth, parseJson, async (request, response) => {
    const id = validateAccountId(request.params.id);
    assertOwner(request.auth, id);
    const body = validateDepositBody(request.body, jsonBody(request));
    const result = await wallet.deposit(id, body.amount, idempotencyKey(request), body);
    response.status(result.status).json(result.body);
  });

  router.post('/transfers', auth, parseJson, async (request, response) => {
    const body = validateTransferBody(request.body, jsonBody(request));
    const key = idempotencyKey(request);
    assertOwner(request.auth, body.from);
    const result = await wallet.transfer(body.from, body.to, body.amount, key, body);
    response.status(result.status).json(result.body);
  });

  router.get('/accounts', optionalAuth(repository), async (request, response) => {
    const ownId = request.auth?.account_id;
    response.json((await repository.listAccounts()).map(a => a.id === ownId ? accountResponse(a) : { id: a.id, name: a.name }) satisfies ListAccountsResponse);
  });

  router.get('/accounts/:id/transfers', auth, async (request, response) => {
    const id = validateAccountId(request.params.id);
    assertOwner(request.auth, id);
    if (await repository.getAccount(id) === undefined) {
      throw new NotFoundError('Account not found');
    }
    response.json((await repository.listAccountTransactions(id)).map((t): AccountTransferResponse => {
      const { transaction_id, created_at, to_id: to, amount_paise: amount } = t;
      return t.type === 'DEPOSIT'
        ? { transaction_id, created_at, type: 'DEPOSIT', from: null, to, amount, direction: 'deposit' }
        : { transaction_id, created_at, type: 'TRANSFER', from: t.from_id, to, amount, direction: t.from_id === id ? 'sent' : 'received' };
    }));
  });

  router.get('/accounts/:id', auth, async (request, response) => {
    const id = validateAccountId(request.params.id);
    assertOwner(request.auth, id);
    const account = await repository.getAccount(id);
    if (account === undefined) {
      throw new NotFoundError('Account not found');
    }
    response.json(accountResponse(account));
  });

  router.get('/transfers/:transactionId', async (request, response) => {
    const record = await repository.getTransfer(validateTransactionId(request.params.transactionId));
    if (record === undefined) {
      throw new NotFoundError('Transaction not found');
    }
    const { id: _id, ...transaction }: typeof record = record;
    response.json(transaction satisfies TransactionResponse);
  });

  router.get('/audit', async (_request, response) => {
    const snapshot = await repository.auditSnapshot();
    const audit: AuditResponse = {
      ...snapshot,
      ok: snapshot.total_balance_paise === snapshot.total_deposited_paise
        && snapshot.transfer_ledger_sum_paise === '0'
        && snapshot.transfer_ledger_mismatch_count === 0
        && snapshot.account_balance_mismatch_count === 0
        && snapshot.negative_balance_count === 0,
    };
    response.json(audit);
  });

  router.use(() => {
    throw new NotFoundError('Route not found');
  });

  return router;
}
