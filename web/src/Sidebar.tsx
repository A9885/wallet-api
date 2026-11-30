import { useRef, type KeyboardEvent } from 'react';
import { accountName } from './api';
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
}

const initials = (a: Account) =>
  a.name ? a.name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() : `#${a.id}`;

export default function Sidebar({ accounts, loadError, selectedId, audit, auditFailed, onSelect, onReload }: Props) {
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

  const ok = audit?.ok === true;
  return (
    <aside className="sidebar" aria-label="Accounts">
      <div className="side-head">
        <h1 id="accounts-h">Accounts</h1>
      </div>

      {loadError && (
        <p className="error">
          Couldn't load accounts. <button type="button" className="secondary small" onClick={onReload}>Retry</button>
        </p>
      )}
      {accounts === null && !loadError && <p className="muted">Loading…</p>}
      {accounts?.length === 0 && <p className="muted">No accounts yet</p>}
      {accounts && accounts.length > 0 && (
        <>
          <ul className="acct-list" role="listbox" aria-labelledby="accounts-h">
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
