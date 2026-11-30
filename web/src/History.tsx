import { useEffect, useState } from 'react';
import { accountName, api } from './api';
import { formatRupees } from './money';
import type { Account, AccountTransfer } from './types';

interface Props {
  accounts: Account[];
  selectedId: number | null;
  version: number; // bumps after every action to trigger a re-fetch
}

export default function History({ accounts, selectedId, version }: Props) {
  const [rows, setRows] = useState<AccountTransfer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    if (selectedId === null) return;
    let stale = false;
    api<AccountTransfer[]>('GET', `/accounts/${selectedId}/transfers`)
      .then((r) => !stale && (setRows(r), setFailed(false)))
      .catch(() => !stale && setFailed(true));
    return () => { stale = true; };
  }, [selectedId, version]);

  // Drop rows from the previously selected account.
  useEffect(() => setRows(null), [selectedId]);

  const nameOf = (id: number) => accountName(accounts.find((a) => a.id === id), id);

  async function copy(ref: string) {
    try {
      await navigator.clipboard.writeText(ref);
      setCopied(ref);
      setTimeout(() => setCopied(''), 2000);
    } catch { /* clipboard unavailable: reference stays selectable */ }
  }

  return (
    <section className="card" aria-labelledby="history-h">
      <h2 id="history-h">History</h2>
      {selectedId === null && <p className="muted">Select an account to see its history</p>}
      {selectedId !== null && failed && <p className="error">Couldn't load history</p>}
      {selectedId !== null && !failed && rows === null && <p className="muted">Loading…</p>}
      {rows?.length === 0 && <p className="muted">No transactions yet</p>}
      {selectedId !== null && rows && rows.length > 0 && (
        <ul className="list" style={{ gap: 0 }}>
          {rows.map((r) => {
            const sign = r.direction === 'sent' ? '−' : '+';
            const label =
              r.direction === 'deposit' ? 'Deposit'
              : r.direction === 'sent' ? `Sent to ${nameOf(r.to)}`
              : `Received from ${nameOf(r.from!)}`;
            return (
              <li className="entry" key={r.transaction_id}>
                <div>
                  <div>{label}</div>
                  <div className="ref">{r.transaction_id}</div>
                  <small className="muted">{new Date(r.created_at).toLocaleString()}</small>{' '}
                  <button type="button" className="secondary small" onClick={() => copy(r.transaction_id)}>
                    {copied === r.transaction_id ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <strong className={`amount ${r.direction === 'deposit' ? '' : r.direction}`}>
                  {sign}{formatRupees(r.amount)}
                </strong>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
