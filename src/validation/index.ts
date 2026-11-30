import type { AccountId, CreateAccountRequest, DepositRequest, TransactionId, TransferRequest } from '../contracts.ts';
import { ValidationError } from '../errors.ts';

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;
const TRANSACTION_ID = /^TXN-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

export const MAX_AMOUNT: typeof import('../contracts.ts').MAX_AMOUNT = 100_000_000;
export const MAX_BALANCE: typeof import('../contracts.ts').MAX_BALANCE = 1_000_000_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return isObject(value) && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
}

function validateInteger(value: unknown, source: string | undefined, label: string, maximum: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum
    || source === undefined || !POSITIVE_INTEGER.test(source) || Number(source) !== value) {
    throw new ValidationError(`${label} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

function readNumericFields(body: unknown, rawBody: Uint8Array, fields: readonly string[]) {
  if (!hasFields(body, fields)) {
    throw new ValidationError(`JSON body must contain exactly these fields: ${fields.join(', ')}`);
  }

  // Express's parsed values alone cannot distinguish 1000 from 1e3 or 1000.0.
  const sources = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8.decode(rawBody), (key: string, value: unknown, context?: { source: string }) => {
      if (typeof value === 'number' && context !== undefined) sources.set(key, context.source);
      return value;
    });
  } catch {
    throw new ValidationError('Invalid JSON request body');
  }

  if (!hasFields(parsed, fields) || fields.some(field => parsed[field] !== body[field])) {
    throw new ValidationError('Invalid JSON request body');
  }
  return { values: parsed, sources };
}

export function validateAmount(value: unknown, source: string): number {
  return validateInteger(value, source, 'amount', MAX_AMOUNT);
}

export function validateIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY.test(value)) {
    throw new ValidationError('Idempotency-Key must be a single value of 8–64 letters, digits, underscores or hyphens');
  }
  return value;
}

export function validateDepositBody(body: unknown, rawBody: Uint8Array): DepositRequest {
  const { values, sources } = readNumericFields(body, rawBody, ['amount']);
  return { amount: validateAmount(values.amount, sources.get('amount') ?? '') };
}

export function validateTransferBody(body: unknown, rawBody: Uint8Array): TransferRequest {
  const { values, sources } = readNumericFields(body, rawBody, ['from', 'to', 'amount']);
  const from = validateInteger(values.from, sources.get('from'), 'from', Number.MAX_SAFE_INTEGER);
  const to = validateInteger(values.to, sources.get('to'), 'to', Number.MAX_SAFE_INTEGER);
  if (from === to) {
    throw new ValidationError('Source and destination accounts must be different');
  }
  return { from, to, amount: validateAmount(values.amount, sources.get('amount') ?? '') };
}

export function validateAccountId(value: unknown): AccountId {
  if (typeof value !== 'string') {
    throw new ValidationError('Account ID must be a positive integer');
  }
  return validateInteger(Number(value), value, 'Account ID', Number.MAX_SAFE_INTEGER);
}

export function validateTransactionId(value: unknown): TransactionId {
  if (typeof value !== 'string' || !TRANSACTION_ID.test(value)) {
    throw new ValidationError('Invalid transaction reference');
  }
  return value as TransactionId;
}

export function validateCreateAccountBody(body: unknown): CreateAccountRequest {
  if (body === undefined || hasFields(body, [])) {
    return {};
  }
  if (!hasFields(body, ['name']) || typeof body.name !== 'string') {
    throw new ValidationError('JSON body may contain only a name string');
  }
  const name = body.name.trim();
  if (name.length === 0 || name.length > 100) {
    throw new ValidationError('Name must contain 1 to 100 characters');
  }
  return { name };
}
