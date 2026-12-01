import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { AccountRecord, Repository } from '../../contracts.ts';
import { ForbiddenError, UnauthorizedError, errorMiddleware } from '../../errors.ts';
import {
  assertOwner,
  generateToken,
  hashToken,
  optionalAuth,
  parseBearerToken,
  requireAuth,
  tokenHashesEqual,
} from '../auth.ts';

const TOKEN = 'A'.repeat(43);

function stubRepo(accounts: AccountRecord[] = []): Repository {
  return {
    getAccountByTokenHash: async (hash: string) => accounts.find((a) => a.token_hash === hash),
  } as unknown as Repository;
}

function account(token: string, id = 7): AccountRecord {
  return { id, name: null, balance_paise: 0, created_at: '2026-01-01T00:00:00.000Z', token_hash: hashToken(token) };
}

async function run(handler: ReturnType<typeof requireAuth>, authorization?: string) {
  const req = { headers: authorization === undefined ? {} : { authorization } } as unknown as Request;
  const next = vi.fn() as unknown as NextFunction & ReturnType<typeof vi.fn>;
  await handler(req, {} as Response, next);
  return { req, next, error: (next as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as unknown };
}

describe('token helpers', () => {
  it('generates unique 43-character base64url tokens', () => {
    const tokens = new Set(Array.from({ length: 50 }, generateToken));
    expect(tokens.size).toBe(50);
    for (const t of tokens) expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('hashes to deterministic lowercase hex SHA-256', () => {
    expect(hashToken(TOKEN)).toBe(hashToken(TOKEN));
    expect(hashToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashToken(TOKEN)).not.toBe(hashToken('B'.repeat(43)));
  });

  it('compares hashes without throwing', () => {
    const h = hashToken(TOKEN);
    expect(tokenHashesEqual(h, h)).toBe(true);
    expect(tokenHashesEqual(h, hashToken('B'.repeat(43)))).toBe(false);
    expect(tokenHashesEqual(h, h.slice(1))).toBe(false);
    expect(tokenHashesEqual(h, '')).toBe(false);
    expect(tokenHashesEqual('zz', 'zz')).toBe(true);
    expect(tokenHashesEqual('zz', 'zy')).toBe(false);
    expect(tokenHashesEqual('é', 'e')).toBe(false);
    expect(tokenHashesEqual(undefined as unknown as string, h)).toBe(false);
  });
});

describe('parseBearerToken', () => {
  it('returns null when the header is absent', () => {
    expect(parseBearerToken(undefined)).toBeNull();
  });

  it('accepts Bearer in any case with a valid token', () => {
    expect(parseBearerToken(`Bearer ${TOKEN}`)).toBe(TOKEN);
    expect(parseBearerToken(`bearer ${TOKEN}`)).toBe(TOKEN);
    expect(parseBearerToken(`BEARER ${TOKEN}`)).toBe(TOKEN);
  });

  it.each([
    ['empty', ''],
    ['scheme only', 'Bearer'],
    ['scheme and space only', 'Bearer '],
    ['wrong scheme', `Basic ${TOKEN}`],
    ['no scheme', TOKEN],
    ['two spaces', `Bearer  ${TOKEN}`],
    ['trailing space', `Bearer ${TOKEN} `],
    ['leading space', ` Bearer ${TOKEN}`],
    ['tab separator', `Bearer\t${TOKEN}`],
    ['too short', `Bearer ${'A'.repeat(42)}`],
    ['too long', `Bearer ${'A'.repeat(44)}`],
    ['bad characters', `Bearer ${'A'.repeat(42)}=`],
    ['plus and slash', `Bearer ${'A'.repeat(41)}+/`],
    ['repeated header', `Bearer ${TOKEN}, Bearer ${TOKEN}`],
    ['newline', `Bearer ${TOKEN}\n`],
  ])('rejects %s', (_name, header) => {
    expect(() => parseBearerToken(header)).toThrow(UnauthorizedError);
  });
});

describe('requireAuth', () => {
  const repo = stubRepo([account(TOKEN)]);

  it('sets req.auth for a known token', async () => {
    const { req, next, error } = await run(requireAuth(repo), `Bearer ${TOKEN}`);
    expect(error).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(req.auth).toEqual({ account_id: 7 });
  });

  it('rejects a missing header, a malformed header and an unknown token', async () => {
    for (const header of [undefined, 'Basic x', `Bearer ${'B'.repeat(43)}`]) {
      const { req, error } = await run(requireAuth(repo), header);
      expect(error).toBeInstanceOf(UnauthorizedError);
      expect(req.auth).toBeUndefined();
    }
  });

  it('rejects when the stored hash does not match the looked-up hash', async () => {
    const liar = { getAccountByTokenHash: async () => account('C'.repeat(43)) } as unknown as Repository;
    expect((await run(requireAuth(liar), `Bearer ${TOKEN}`)).error).toBeInstanceOf(UnauthorizedError);
  });
});

describe('optionalAuth', () => {
  const repo = stubRepo([account(TOKEN)]);

  it('continues unauthenticated without a header', async () => {
    const { req, next, error } = await run(optionalAuth(repo));
    expect(error).toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
    expect(req.auth).toBeUndefined();
  });

  it('authenticates a valid token', async () => {
    expect((await run(optionalAuth(repo), `Bearer ${TOKEN}`)).req.auth).toEqual({ account_id: 7 });
  });

  it('rejects a present but bad or unknown token', async () => {
    for (const header of ['', 'Basic x', `Bearer ${'B'.repeat(43)}`]) {
      expect((await run(optionalAuth(repo), header)).error).toBeInstanceOf(UnauthorizedError);
    }
  });
});

describe('async repository failures', () => {
  const failing = (error: unknown) =>
    ({ getAccountByTokenHash: () => Promise.reject(error) }) as unknown as Repository;

  it.each([
    ['requireAuth', requireAuth],
    ['optionalAuth', optionalAuth],
  ])('%s forwards a rejected lookup to next exactly once and does not reject', async (_n, make) => {
    const boom = new Error('lookup failed');
    const { req, next, error } = await run(make(failing(boom)), `Bearer ${TOKEN}`);
    expect(next).toHaveBeenCalledExactlyOnceWith(boom);
    expect(error).toBe(boom);
    expect(req.auth).toBeUndefined();
  });

  it('forwards a synchronous throw from the lookup exactly once', async () => {
    const boom = new Error('sync');
    const repo = { getAccountByTokenHash: () => { throw boom; } } as unknown as Repository;
    const { next } = await run(requireAuth(repo), `Bearer ${TOKEN}`);
    expect(next).toHaveBeenCalledExactlyOnceWith(boom);
  });

  it('does not call next twice when a downstream next() throws', async () => {
    const req = { headers: { authorization: `Bearer ${TOKEN}` } } as unknown as Request;
    const next = vi.fn(() => { throw new Error('downstream'); });
    await expect(requireAuth(stubRepo([account(TOKEN)]))(req, {} as Response, next as unknown as NextFunction))
      .rejects.toThrow('downstream');
    expect(next).toHaveBeenCalledOnce();
  });

  it('does not look the token up when the header is malformed or absent', async () => {
    const lookup = vi.fn();
    const repo = { getAccountByTokenHash: lookup } as unknown as Repository;
    await run(requireAuth(repo), 'Basic x');
    await run(requireAuth(repo));
    await run(optionalAuth(repo));
    expect(lookup).not.toHaveBeenCalled();
  });

  it('maps a rejected lookup to a generic response without secrets or SQL', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const secret = new Error('libsql://my-db.turso.io token=eyJSECRET SELECT * FROM accounts');
      const { error } = await run(requireAuth(failing(secret)), `Bearer ${TOKEN}`);
      const json = vi.fn();
      const status = vi.fn().mockReturnValue({ json });
      errorMiddleware(error, {} as Request, { headersSent: false, status, set: vi.fn() } as unknown as Response, vi.fn());
      expect(status).toHaveBeenCalledWith(500);
      const body = JSON.stringify(json.mock.calls[0]?.[0]);
      for (const leak of ['turso', 'eyJ', 'SELECT', 'libsql']) expect(body).not.toContain(leak);
    } finally {
      log.mockRestore();
    }
  });
});

describe('assertOwner', () => {
  it('passes for the owner', () => {
    expect(() => assertOwner({ account_id: 3 }, 3)).not.toThrow();
  });

  it('throws ForbiddenError for another account or no auth', () => {
    expect(() => assertOwner({ account_id: 3 }, 4)).toThrow(ForbiddenError);
    expect(() => assertOwner(undefined, 3)).toThrow(ForbiddenError);
  });
});

describe('auth error mapping', () => {
  function respond(error: unknown) {
    const json = vi.fn();
    const status = vi.fn().mockReturnValue({ json });
    const set = vi.fn();
    errorMiddleware(error, {} as Request, { headersSent: false, status, set } as unknown as Response, vi.fn());
    return { status, json, set };
  }

  it('maps UnauthorizedError to 401 with WWW-Authenticate', () => {
    const { status, json, set } = respond(new UnauthorizedError('Valid bearer token required'));
    expect(status).toHaveBeenCalledWith(401);
    expect(json).toHaveBeenCalledWith({ error: 'unauthorized', message: 'Valid bearer token required' });
    expect(set).toHaveBeenCalledWith('WWW-Authenticate', 'Bearer');
  });

  it('maps ForbiddenError to 403 without the challenge header', () => {
    const { status, json, set } = respond(new ForbiddenError('Token does not grant access to this account'));
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith({ error: 'forbidden', message: 'Token does not grant access to this account' });
    expect(set).not.toHaveBeenCalled();
  });

  it('never echoes the token or its hash in error bodies', async () => {
    const token = generateToken();
    const hash = hashToken(token);
    const repo = stubRepo([account('C'.repeat(43))]);
    const bodies: string[] = [];
    for (const header of [`Bearer ${token}`, `Bearer ${token}x`, `Basic ${token}`]) {
      const { error } = await run(requireAuth(repo), header);
      bodies.push(JSON.stringify(respond(error).json.mock.calls[0]?.[0]));
    }
    try {
      assertOwner({ account_id: 1 }, 2);
    } catch (error) {
      bodies.push(JSON.stringify(respond(error).json.mock.calls[0]?.[0]));
    }
    for (const body of bodies) {
      expect(body).not.toContain(token);
      expect(body).not.toContain(hash);
    }
  });
});
