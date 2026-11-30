import { useState, type FormEvent } from 'react';
import { ApiError, accountName, api } from './api';
import { formatRupees } from './money';
import type { Account } from './types';

interface Props {
  accounts: Account[] | null;
  loadError: boolean;
  selectedId: number | null;
  onSelect: (id: number) => void;
  onCreated: (account: Account) => void;
  onReload: () => void;
}

export default function Accounts({ accounts, loadError, selectedId, onSelect, onCreated, onReload }: Props) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Enter a name');
      return;
    }
    setError('');
    setPending(true);
    try {
      const account = await api<Account>('POST', '/accounts', { body: { name: trimmed } });
      setName('');
      onCreated(account);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 400 ? err.message : "Couldn't reach the server");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="card" aria-labelledby="accounts-h">
      <h2 id="accounts-h">Accounts</h2>
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="new-name">Create account</label>
          <input
            id="new-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name, e.g. Alice"
            aria-invalid={!!error}
            aria-describedby={error ? 'new-name-err' : undefined}
          />
          {error && <p className="error" id="new-name-err">{error}</p>}
        </div>
        <button type="submit" disabled={pending}>{pending ? 'Creating…' : 'Create'}</button>
      </form>

      {loadError && (
        <p className="error">
          Couldn't load accounts. <button type="button" className="secondary small" onClick={onReload}>Retry</button>
        </p>
      )}
      {accounts === null && !loadError && <p className="muted">Loading…</p>}
      {accounts?.length === 0 && <p className="muted">Create your first account</p>}
      {accounts && accounts.length > 0 && (
        <ul className="list">
          {accounts.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                className="item"
                aria-pressed={a.id === selectedId}
                onClick={() => onSelect(a.id)}
              >
                <span>
                  {accountName(a)}
                  <small>ID {a.id}</small>
                </span>
                <span className="amount">{formatRupees(a.balance)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
