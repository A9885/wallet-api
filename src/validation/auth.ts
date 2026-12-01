import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { AccountId, AccountToken, AuthContext, Repository } from '../contracts.ts';
import { ForbiddenError, UnauthorizedError } from '../errors.ts';

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

const BEARER = /^bearer (.+)$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function generateToken(): AccountToken {
  return randomBytes(32).toString('base64url');
}

export function hashToken(token: AccountToken): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokenHashesEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function parseBearerToken(header: string | undefined): AccountToken | null {
  if (header === undefined) return null;
  const token = typeof header === 'string' ? BEARER.exec(header)?.[1] : undefined;
  if (token === undefined || !TOKEN.test(token)) {
    throw new UnauthorizedError('Valid bearer token required');
  }
  return token;
}

async function authenticate(repository: Repository, header: string | undefined): Promise<AuthContext | null> {
  const token = parseBearerToken(header);
  if (token === null) return null;
  const hash = hashToken(token);
  const account = await repository.getAccountByTokenHash(hash);
  if (account === undefined || !tokenHashesEqual(account.token_hash, hash)) {
    throw new UnauthorizedError('Valid bearer token required');
  }
  return { account_id: account.id };
}

// next() is called outside the try so a downstream throw is never forwarded twice; any failure
// before it (including a rejected lookup) is forwarded exactly once and the handler resolves.
export function requireAuth(repository: Repository): RequestHandler {
  return async (req, _res, next) => {
    try {
      // A missing header is a 401 here; authenticate's null means "absent".
      const auth = await authenticate(repository, req.headers.authorization);
      if (auth === null) throw new UnauthorizedError('Valid bearer token required');
      req.auth = auth;
    } catch (error) {
      next(error);
      return;
    }
    next();
  };
}

export function optionalAuth(repository: Repository): RequestHandler {
  return async (req, _res, next) => {
    try {
      const auth = await authenticate(repository, req.headers.authorization);
      if (auth !== null) req.auth = auth;
    } catch (error) {
      next(error);
      return;
    }
    next();
  };
}

export function assertOwner(auth: AuthContext | undefined, accountId: AccountId): void {
  if (auth === undefined || auth.account_id !== accountId) {
    throw new ForbiddenError('Token does not grant access to this account');
  }
}
