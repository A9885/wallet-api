import { LibsqlBatchError, LibsqlError } from '@libsql/client';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  BalanceLimitError,
  ConflictError,
  InsufficientFundsError,
  NotFoundError,
  UnsupportedMediaTypeError,
  ValidationError,
  errorMiddleware,
} from '../../errors.ts';

function captureError(error: unknown, headersSent = false) {
  const json = vi.fn();
  const status = vi.fn().mockReturnValue({ json });
  const next = vi.fn();
  const response = { headersSent, status } as unknown as Response;
  errorMiddleware(error, {} as Request, response, next);
  return { status, json, next };
}

describe('wallet error middleware', () => {
  it.each([
    [ValidationError, 400, 'validation_error'],
    [NotFoundError, 404, 'not_found'],
    [ConflictError, 409, 'idempotency_conflict'],
    [UnsupportedMediaTypeError, 415, 'unsupported_media_type'],
    [InsufficientFundsError, 422, 'insufficient_funds'],
    [BalanceLimitError, 422, 'balance_limit'],
  ] as const)('maps %s to %s %s', (WalletError, status, code) => {
    const { status: responseStatus, json, next } = captureError(new WalletError('Safe wallet message'));
    expect(responseStatus).toHaveBeenCalledExactlyOnceWith(status);
    expect(json).toHaveBeenCalledExactlyOnceWith({ error: code, message: 'Safe wallet message' });
    expect(next).not.toHaveBeenCalled();
  });

  it.each([
    ['entity.parse.failed', 400, 'validation_error'],
    ['request.aborted', 400, 'validation_error'],
    ['request.size.invalid', 400, 'validation_error'],
    ['entity.too.large', 400, 'payload_too_large'],
    ['charset.unsupported', 415, 'unsupported_media_type'],
    ['encoding.unsupported', 415, 'unsupported_media_type'],
  ])('maps parser error %s without exposing its body or diagnostic', (type, status, code) => {
    const failure = Object.assign(new SyntaxError('parser diagnostic'), { type, body: 'private payload' });
    const result = captureError(failure);
    expect(result.status).toHaveBeenCalledExactlyOnceWith(status);
    expect(result.json).toHaveBeenCalledExactlyOnceWith({ error: code, message: expect.any(String) });
    const body = JSON.stringify(result.json.mock.calls[0]);
    expect(body).not.toContain('parser diagnostic');
    expect(body).not.toContain('private payload');
  });

  it('maps SQLite contention to a generic retryable response', () => {
    const error = Object.assign(new Error('table and filesystem details'), { code: 'SQLITE_BUSY_SNAPSHOT' });
    const result = captureError(error);
    expect(result.status).toHaveBeenCalledExactlyOnceWith(503);
    expect(result.json).toHaveBeenCalledExactlyOnceWith({
      error: 'database_busy', message: 'Database is busy. Try again later.',
    });
  });

  it('logs an unknown error locally but returns only a generic 500 response', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const error = Object.assign(new Error('confidential SQL'), { status: 418 });
      const result = captureError(error);
      expect(log).toHaveBeenCalledWith('Unexpected wallet request failure', error);
      expect(result.status).toHaveBeenCalledExactlyOnceWith(500);
      expect(result.json).toHaveBeenCalledExactlyOnceWith({
        error: 'internal_error', message: 'Internal server error',
      });
    } finally {
      log.mockRestore();
    }
  });

  it('delegates to Express after a response has started', () => {
    const error = new Error('late failure');
    const result = captureError(error, true);
    expect(result.next).toHaveBeenCalledExactlyOnceWith(error);
    expect(result.status).not.toHaveBeenCalled();
    expect(result.json).not.toHaveBeenCalled();
  });
});

describe('hosted database error mapping', () => {
  const GENERIC = { error: 'database_busy', message: 'Database is busy. Try again later.' };
  const SECRET = 'libsql://wallet-prod.turso.io authToken=eyJSECRETTOKEN SELECT balance_paise FROM accounts';

  it.each([
    'SQLITE_BUSY',
    'SQLITE_BUSY_SNAPSHOT',
    'SQLITE_LOCKED',
    'SQLITE_INTERRUPT',
    'HRANA_WEBSOCKET_ERROR',
    'HRANA_CLOSED_ERROR',
    'SERVER_ERROR',
    'CLIENT_CLOSED',
    'TRANSACTION_CLOSED',
  ])('maps LibsqlError %s to a generic 503 without leaking the cause', (code) => {
    const result = captureError(new LibsqlError(SECRET, code, undefined, undefined, new Error(SECRET)));
    expect(result.status).toHaveBeenCalledExactlyOnceWith(503);
    expect(result.json).toHaveBeenCalledExactlyOnceWith(GENERIC);
    const body = JSON.stringify(result.json.mock.calls[0]);
    for (const leak of ['turso', 'eyJ', 'SELECT', 'libsql']) expect(body).not.toContain(leak);
  });

  it('maps a LibsqlBatchError with a busy code to 503', () => {
    const result = captureError(new LibsqlBatchError(SECRET, 1, 'SQLITE_BUSY'));
    expect(result.status).toHaveBeenCalledExactlyOnceWith(503);
    expect(result.json).toHaveBeenCalledExactlyOnceWith(GENERIC);
  });

  it.each([
    ['fetch failure', new TypeError('fetch failed', { cause: new Error('ECONNRESET') })],
    ['abort', new DOMException('aborted', 'AbortError')],
    ['timeout', new DOMException('timed out', 'TimeoutError')],
  ])('maps a transport %s to 503', (_name, error) => {
    const result = captureError(error);
    expect(result.status).toHaveBeenCalledExactlyOnceWith(503);
    expect(result.json).toHaveBeenCalledExactlyOnceWith(GENERIC);
  });

  it.each([
    'SQLITE_ERROR',
    'SQLITE_CONSTRAINT',
    'SQLITE_CORRUPT',
    'SQLITE_IOERR',
    'URL_INVALID',
    'HRANA_PROTO_ERROR',
    'PROTOCOL_VERSION_ERROR',
    'INTERNAL_ERROR',
    'UNKNOWN',
  ])('keeps LibsqlError %s as a generic 500 with no leakage', (code) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = captureError(new LibsqlError(SECRET, code));
      expect(result.status).toHaveBeenCalledExactlyOnceWith(500);
      expect(result.json).toHaveBeenCalledExactlyOnceWith({ error: 'internal_error', message: 'Internal server error' });
    } finally {
      log.mockRestore();
    }
  });

  it('keeps an unrelated TypeError and a plain Error generic 500', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const error of [new TypeError('x is not a function'), new Error(SECRET)]) {
        const result = captureError(error);
        expect(result.status).toHaveBeenCalledExactlyOnceWith(500);
        expect(JSON.stringify(result.json.mock.calls[0])).not.toContain('turso');
      }
    } finally {
      log.mockRestore();
    }
  });

  it('does not handle IdempotencyRaceError (the service re-runs it); it would surface as a generic 500', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = captureError(new Error('IdempotencyRaceError'));
      expect(result.status).toHaveBeenCalledExactlyOnceWith(500);
    } finally {
      log.mockRestore();
    }
  });
});
