import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../errors.ts';
import {
  MAX_AMOUNT,
  MAX_BALANCE,
  validateAccountId,
  validateAmount,
  validateCreateAccountBody,
  validateDepositBody,
  validateIdempotencyKey,
  validateTransactionId,
  validateTransferBody,
} from '../index.ts';

describe('wallet validators', () => {
  it('accepts both amount boundaries and exposes the agreed balance limit', () => {
    expect(validateAmount(1, '1')).toBe(1);
    expect(validateAmount(MAX_AMOUNT, '100000000')).toBe(MAX_AMOUNT);
    expect(MAX_BALANCE).toBe(1_000_000_000);
  });

  it.each([
    ['100', '100'],
    [100.5, '100.5'],
    [1000, '1e3'],
    [1000, '1000.0'],
    [-1, '-1'],
    [0, '0'],
    [NaN, 'NaN'],
    [true, 'true'],
    [2 ** 60, '1152921504606846976'],
    [MAX_AMOUNT + 1, '100000001'],
    [100, '101'],
    [100, '100\n'],
  ])('rejects amount %s with source %s', (value, source) => {
    expect(() => validateAmount(value, source)).toThrow(ValidationError);
  });

  it('accepts 8–64 character keys without modification', () => {
    const shortest = 'Abcd_123';
    const longest = 'a-'.repeat(32);
    expect(validateIdempotencyKey(shortest)).toBe(shortest);
    expect(validateIdempotencyKey(longest)).toBe(longest);
  });

  it.each([undefined, ['abcdefgh'], 12345678, '1234567', 'a'.repeat(65), ' abcdefgh', 'abcdefgh, abcdefgh'])(
    'rejects invalid or repeated key %j',
    value => expect(() => validateIdempotencyKey(value)).toThrow(ValidationError),
  );

  it('checks original numeric tokens despite parsed values and accepts JSON layout variations', () => {
    const body = { from: 1, to: 2, amount: 1000 };
    expect(validateTransferBody(body, Buffer.from('{ "amount": 1000, "to": 2, "from": 1 }'))).toEqual(body);
    expect(validateDepositBody({ amount: 1000 }, Buffer.from('{"amount": 1000}'))).toEqual({ amount: 1000 });
    expect(() => validateTransferBody(body, Buffer.from('{"from": 1e0, "to": 2, "amount": 1000}'))).toThrow(ValidationError);
    expect(() => validateDepositBody({ amount: 1000 }, Buffer.from('{"amount": 1e3}'))).toThrow(ValidationError);
    expect(() => validateDepositBody({ amount: 1000 }, Buffer.from('{"amount": 1000.0}'))).toThrow(ValidationError);
  });

  it('rejects malformed raw bytes, mismatched bodies, extra fields, and self-transfers', () => {
    expect(() => validateDepositBody({ amount: 1 }, Buffer.from('{"amount":'))).toThrow(ValidationError);
    expect(() => validateDepositBody({ amount: 1 }, Buffer.from([0xff]))).toThrow(ValidationError);
    expect(() => validateDepositBody({ amount: 1 }, Buffer.from('{"amount": 2}'))).toThrow(ValidationError);
    const extra = { from: 1, to: 2, amount: 5, transaction_id: 'TXN-custom' };
    expect(() => validateTransferBody(extra, Buffer.from(JSON.stringify(extra)))).toThrow(ValidationError);
    const same = { from: 1, to: 1, amount: 5 };
    expect(() => validateTransferBody(same, Buffer.from(JSON.stringify(same)))).toThrow('must be different');
  });

  it('checks canonical account and transaction references', () => {
    expect(validateAccountId('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    for (const invalid of ['01', '1e3', '9007199254740992', '0', ' 1', 1]) {
      expect(() => validateAccountId(invalid)).toThrow(ValidationError);
    }
    expect(validateTransactionId('TXN-01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe('TXN-01ARZ3NDEKTSV4RRFFQ69G5FAV');
    expect(() => validateTransactionId('TXN-81ARZ3NDEKTSV4RRFFQ69G5FAV')).toThrow(ValidationError);
  });

  it('accepts an absent create-account body and checks explicit names', () => {
    expect(validateCreateAccountBody(undefined)).toEqual({});
    expect(validateCreateAccountBody({})).toEqual({});
    expect(validateCreateAccountBody({ name: ' Ada ' })).toEqual({ name: 'Ada' });
    for (const invalid of [null, [], { name: '' }, { name: 'x'.repeat(101) }, { name: 1 }, { id: 1 }]) {
      expect(() => validateCreateAccountBody(invalid)).toThrow(ValidationError);
    }
  });
});
