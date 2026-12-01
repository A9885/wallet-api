import { dropToken, getToken } from './tokens';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/** Thrown when fetch itself fails (server down, offline). */
export class NetworkError extends Error {}

export async function api<T>(
  method: 'GET' | 'POST',
  path: string,
  opts: { body?: unknown; key?: string; auth?: number | string } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.key) headers['Idempotency-Key'] = opts.key;
  const accountId = typeof opts.auth === 'number' ? opts.auth : undefined;
  const token = accountId === undefined ? opts.auth : getToken(accountId);
  if (accountId !== undefined && !token) throw new ApiError(401, 'unauthorized', 'No token');
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      cache: token ? 'no-store' : undefined,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new NetworkError("Couldn't reach the server");
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && accountId !== undefined && getToken(accountId) === token) dropToken(accountId);
  if (!res.ok) throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Request failed');
  return data as T;
}

export const accountName = (a: { id: number; name: string | null } | undefined, id?: number) =>
  a?.name ?? `Account #${a?.id ?? id}`;

/** Name with account number, e.g. "A (#1)"; an unnamed account stays "Account #3". */
export const labelOf = (a: { id: number; name: string | null } | undefined, id?: number) =>
  a?.name ? `${a.name} (#${a.id})` : accountName(a, id);

export const initials = (a: { id: number; name: string | null }) =>
  a.name ? a.name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() : `#${a.id}`;
