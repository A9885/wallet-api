import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ApiError, accountName, api, initials } from './api';
import Icon from './Icon';
import { goTo } from './nav';
import { formatRupees } from './money';
import type { Account, Audit } from './types';

interface Props {
  accounts: Account[] | null;
  loadError: boolean;
  selectedId: number | null;
  audit: Audit | null;
  auditFailed: boolean;
  onSelect: (id: number) => void;
  onReload: () => void;
  onCreated: (account: Account) => void;
}

const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export default function Sidebar({ accounts, loadError, selectedId, audit, auditFailed, onSelect, onReload, onCreated }: Props) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const refs = useRef<(HTMLLIElement | null)[]>([]);

  // Roving focus: arrows move focus, Enter/Space selects.
  function onKey(e: KeyboardEvent, id: number, i: number) {
    const last = (accounts?.length ?? 1) - 1;
    const next = { ArrowDown: Math.min(i + 1, last), ArrowUp: Math.max(i - 1, 0), Home: 0, End: last }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      refs.current[next]?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(id);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setError('Enter a name');
    setError('');
    setPending(true);
    try {
      const account = await api<Account>('POST', '/accounts', { body: { name: trimmed } });
      setName('');
      setOpen(false);
      onCreated(account);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 400 ? err.message : "Couldn't reach the server");
    } finally {
      setPending(false);
    }
  }

  const ok = audit?.ok === true;
  return (
    <aside className="sidebar" aria-label="Sidebar">
      <div className="brand">
        <span className="brand-icon"><Icon name="wallet" size={26} /></span>
        <span className="brand-name">My Wallet</span>
      </div>

      <nav className="side-nav" aria-label="Main">
        <button type="button" className="nav-item active" aria-current="page" onClick={() => scrollTo({ top: 0, behavior: reduceMotion() ? 'auto' : 'smooth' })}>
          <Icon name="home" /> Dashboard
        </button>
        <button type="button" className="nav-item" onClick={() => goTo('#acct-list', '#acct-list [tabindex="0"]')}>
          <Icon name="wallet" /> Accounts
        </button>
        <button type="button" className="nav-item" onClick={() => goTo('#history', '#history')}>
          <Icon name="swap" /> Transactions
        </button>
      </nav>

      <div className="side-head">
        <h2 id="accounts-h">My Accounts</h2>
        <button
          type="button"
          className="icon-btn"
          aria-label="Create account"
          aria-expanded={open}
          aria-controls="create-form"
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="plus" size={18} />
        </button>
      </div>

      {open && (
        <form id="create-form" className="create" onSubmit={create} noValidate aria-label="Create account">
          <div className="field">
            <label htmlFor="new-name">Name</label>
            <input
              id="new-name"
              autoFocus
              value={name}
              onChange={(e) => { setName(e.target.value); setError(''); }}
              onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
              placeholder="e.g. Alice"
              aria-invalid={!!error}
              aria-describedby={error ? 'new-name-err' : undefined}
            />
            {error && <p className="error" id="new-name-err">{error}</p>}
          </div>
          <button type="submit" disabled={pending}>{pending ? 'Creating…' : 'Create'}</button>
        </form>
      )}

      {loadError && (
        <p className="error">
          Couldn't load accounts. <button type="button" className="secondary small" onClick={onReload}>Retry</button>
        </p>
      )}
      {accounts === null && !loadError && <p className="muted">Loading…</p>}
      {accounts?.length === 0 && <p className="muted">No accounts yet</p>}
      {accounts && accounts.length > 0 && (
        <>
          <ul id="acct-list" className="acct-list" role="listbox" aria-labelledby="accounts-h">
            {accounts.map((a, i) => (
              <li
                key={a.id}
                ref={(el) => { refs.current[i] = el; }}
                role="option"
                aria-selected={a.id === selectedId}
                aria-current={a.id === selectedId ? 'true' : undefined}
                tabIndex={a.id === selectedId ? 0 : -1}
                className="acct"
                onClick={() => onSelect(a.id)}
                onKeyDown={(e) => onKey(e, a.id, i)}
              >
                <span className="avatar" aria-hidden="true">{initials(a)}</span>
                <span className="acct-text">
                  <span className="acct-name">{accountName(a)}</span>
                  <span className="acct-bal">{formatRupees(a.balance)}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="acct-select">
            <label htmlFor="acct-select" className="sr-only">Switch account</label>
            <select id="acct-select" value={selectedId ?? ''} onChange={(e) => onSelect(Number(e.target.value))}>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>{accountName(a)} · {formatRupees(a.balance)}</option>
              ))}
            </select>
          </div>
        </>
      )}

      <div className="side-foot">
        {audit && <span className={`badge ${ok ? 'good' : 'bad'}`}>{ok ? 'Books balanced' : 'Audit failed'}</span>}
        {!audit && auditFailed && <span className="badge bad">Audit unavailable</span>}
      </div>
    </aside>
  );
}
