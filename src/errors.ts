import type { NextFunction, Request, Response } from 'express';
import type { ErrorBody, ErrorCode } from './contracts.ts';

abstract class WalletError extends Error {
  abstract readonly status: number;
  abstract readonly code: ErrorCode;

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ValidationError extends WalletError {
  readonly status = 400;
  readonly code = 'validation_error';
}

export class NotFoundError extends WalletError {
  readonly status = 404;
  readonly code = 'not_found';
}

export class ConflictError extends WalletError {
  readonly status = 409;
  readonly code = 'idempotency_conflict';
}

export class UnauthorizedError extends WalletError {
  readonly status = 401;
  readonly code = 'unauthorized';
}

export class ForbiddenError extends WalletError {
  readonly status = 403;
  readonly code = 'forbidden';
}

export class InsufficientFundsError extends WalletError {
  readonly status = 422;
  readonly code = 'insufficient_funds';
}

export class BalanceLimitError extends WalletError {
  readonly status = 422;
  readonly code = 'balance_limit';
}

export class UnsupportedMediaTypeError extends WalletError {
  readonly status = 415;
  readonly code = 'unsupported_media_type';
}

// LibsqlError `code` values (@libsql/client 0.18.0) that mean contention, a lost or closed connection, a
// timeout or an unknown commit outcome. The client retries safely with the same Idempotency-Key.
//  SQLITE_BUSY*, SQLITE_LOCKED, SQLITE_INTERRUPT: sqlite3.js sqliteErrorCodes / local file client.
//  HRANA_WEBSOCKET_ERROR, HRANA_CLOSED_ERROR, SERVER_ERROR: hrana.js mapHranaErrorCode (remote client).
//  CLIENT_CLOSED, TRANSACTION_CLOSED: thrown directly by the ws/http/sqlite3 clients.
const UNAVAILABLE_CODES = new Set([
  'SQLITE_LOCKED',
  'SQLITE_INTERRUPT',
  'HRANA_WEBSOCKET_ERROR',
  'HRANA_CLOSED_ERROR',
  'SERVER_ERROR',
  'CLIENT_CLOSED',
  'TRANSACTION_CLOSED',
]);
// Transport failures that the web client does not wrap: Node's fetch rejects with TypeError('fetch failed'),
// and an aborted or timed-out request rejects with an AbortError or TimeoutError DOMException.
const UNAVAILABLE_NAMES = new Set(['AbortError', 'TimeoutError']);

function isDatabaseUnavailable(error: object): boolean {
  if ('code' in error && typeof error.code === 'string') {
    return /^SQLITE_BUSY(?:_|$)/.test(error.code) || UNAVAILABLE_CODES.has(error.code);
  }
  if ('name' in error && typeof error.name === 'string' && UNAVAILABLE_NAMES.has(error.name)) return true;
  return error instanceof TypeError && error.message === 'fetch failed';
}

function describeError(error: unknown): [status: number, body: ErrorBody] {
  if (error instanceof WalletError) {
    return [error.status, { error: error.code, message: error.message }];
  }

  if (error instanceof URIError && 'status' in error && error.status === 400) {
    return [400, { error: 'validation_error', message: 'Invalid request path' }];
  }

  if (error !== null && typeof error === 'object') {
    if ('type' in error) {
      switch (error.type) {
        case 'entity.parse.failed':
        case 'request.aborted':
        case 'request.size.invalid':
          return [400, { error: 'validation_error', message: 'Invalid JSON request body' }];
        case 'entity.too.large':
          return [400, { error: 'payload_too_large', message: 'JSON request body exceeds the size limit' }];
        case 'charset.unsupported':
        case 'encoding.unsupported':
          return [415, { error: 'unsupported_media_type', message: 'Unsupported request encoding' }];
      }
    }

    if (isDatabaseUnavailable(error)) {
      return [503, { error: 'database_busy', message: 'Database is busy. Try again later.' }];
    }
  }

  console.error('Unexpected wallet request failure', error);
  return [500, { error: 'internal_error', message: 'Internal server error' }];
}

export function errorMiddleware(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  const [status, body] = describeError(error);
  if (error instanceof UnauthorizedError) res.set('WWW-Authenticate', 'Bearer');
  res.status(status).json(body);
}
