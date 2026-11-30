import { useEffect, useState } from 'react';
import { accountName, api } from './api';
import { formatRupees } from './money';
import type { Account, AccountTransfer } from './types';

interface Props {
  accounts: Account[];
  selectedId: number;
  version: number; // bumps after every action to trigger a re-fetch
}

export default function History({ accounts, selectedId, version }: Props) {
  const [rows, setRows] = useState<AccountTransfer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState('');

  useEffect(() => {
    let stale = false;
    api<AccountTransfer[]>('GET', `/accounts/${selectedId}/transfers`)
      .then((r) => !stale && (setRows(r), setFailed(false)))
      .catch(() => !stale && setFailed(true));
    return () => { stale = true; };
  }, [selectedId, version]);

  const nameOf = (id: number) => accountName(accounts.find((a) => a.id === id), id);

  async function copy(ref: string) {
    try {
      await navigator.clipboard.writeText(ref);
      setCopied(ref);
      setTimeout(() => setCopied(''), 2000);
    } catch { /* clipboard unavailable: reference stays selectable */ }
  }

  return (
    <section id="history" tabIndex={-1} className="card" aria-labelledby="history-h" aria-busy={rows === null && !failed}>
      <h3 id="history-h">History</h3>
      {failed && <p className="error">Couldn't load history</p>}
      {!failed && rows === null && (
        <div className="skeleton" aria-label="Loading history" role="status">
          <span /><span /><span />
        </div>
      )}
      {rows?.length === 0 && <p className="muted">No transactions yet</p>}
      {rows && rows.length > 0 && (
        <ul className="list" style={{ gap: 0 }}>
          {rows.map((r) => {
            const sign = r.direction === 'sent' ? '−' : '+';
            const who =
              r.direction === 'deposit' ? 'Deposit'
              : r.direction === 'sent' ? nameOf(r.to)
              : nameOf(r.from!);
            return (
              <li className="entry" key={r.transaction_id}>
                <div>
                  <div>{who}</div>
                  <small className="muted">{new Date(r.created_at).toLocaleString()}</small>
                  <div className="ref">{r.transaction_id}</div>
                  <button type="button" className="secondary small" onClick={() => copy(r.transaction_id)}>
                    {copied === r.transaction_id ? 'Copied' : 'Copy reference'}
                  </button>
                </div>
                <strong className={`amount ${r.direction === 'sent' ? 'sent' : 'received'}`}>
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
