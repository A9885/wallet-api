import { useRef, useState } from 'react';
import { ApiError, NetworkError, api } from './api';

export interface Names { insufficient: string; limit: string }

function describe(err: ApiError, names: Names): string {
  if (err.code === 'insufficient_funds') return `Not enough balance in ${names.insufficient}`;
  if (err.code === 'balance_limit') return `This would take ${names.limit} over the balance limit`;
  if (err.code === 'not_found') return 'Account not found';
  if (err.code === 'idempotency_conflict') return 'This request was already used with different details';
  return err.message;
}

/**
 * Sends one money-moving POST. The Idempotency-Key is created per submit and kept only
 * while the outcome is unknown (network error), so Retry replays the same key and body.
 */
export function useMutation<T>() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [canRetry, setCanRetry] = useState(false);
  const last = useRef<{ path: string; body: unknown; key: string; names: Names } | null>(null);

  async function send(): Promise<T | undefined> {
    const req = last.current;
    if (!req) return undefined;
    setPending(true);
    setError('');
    setCanRetry(false);
    try {
      const data = await api<T>('POST', req.path, { body: req.body, key: req.key });
      last.current = null;
      return data;
    } catch (err) {
      if (err instanceof NetworkError) {
        setError("Couldn't reach the server");
        setCanRetry(true);
      } else {
        last.current = null; // 4xx/5xx answered: the key is spent
        setError(err instanceof ApiError ? describe(err, req.names) : 'Something went wrong');
      }
      return undefined;
    } finally {
      setPending(false);
    }
  }

  return {
    pending,
    error,
    canRetry,
    setError,
    clear() { if (!canRetry) setError(''); },
    submit(path: string, body: unknown, names: Names) {
      last.current = { path, body, key: crypto.randomUUID(), names };
      return send();
    },
    retry: send,
  };
}
