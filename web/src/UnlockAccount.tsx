import { useState, type FormEvent } from 'react';
import { api, ApiError } from './api';
import { setToken } from './tokens';
import type { Account } from './types';

export default function UnlockAccount({ id, onUnlocked }: { id: number; onUnlocked: () => void }) {
  const [token, setValue] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function unlock(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    const candidate = token.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(candidate)) return setError('Enter a valid account token.');
    setError('');
    setPending(true);
    try {
      const account = await api<Account>('GET', `/accounts/${id}`, { auth: candidate });
      if (account?.id !== id) return setError("Couldn't verify the account. Try again.");
      if (!setToken(id, candidate)) return setError('Allow browser storage for this site and try again.');
      onUnlocked();
    } catch (err) {
      setError(err instanceof ApiError && (err.status === 401 || err.status === 403)
        ? 'This token does not unlock this account.'
        : "Couldn't verify the account. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="card token-notice" onSubmit={unlock} aria-labelledby="unlock-heading">
      <h2 id="unlock-heading">Unlock this account</h2>
      <p id="unlock-help" className="muted">Paste your saved token, or use + in My Accounts to create a new wallet.</p>
      <div className="row">
        <label htmlFor="unlock-token" className="sr-only">Saved account token</label>
        <input
          id="unlock-token"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(e) => { setValue(e.target.value); setError(''); }}
          aria-invalid={!!error}
          aria-describedby={error ? 'unlock-help unlock-error' : 'unlock-help'}
          disabled={pending}
        />
        <button type="submit" disabled={pending}>{pending ? 'Checking…' : 'Unlock account'}</button>
      </div>
      {error && <p className="error" id="unlock-error" role="alert">{error}</p>}
    </form>
  );
}
