import { useEffect, useState } from 'react';
import CardHead from './CardHead';
import Icon from './Icon';
import { api, labelOf } from './api';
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
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | AccountTransfer['direction']>('all');

  useEffect(() => {
    let stale = false;
    api<AccountTransfer[]>('GET', `/accounts/${selectedId}/transfers`, { auth: selectedId })
      .then((r) => !stale && (setRows(r), setFailed(false)))
      .catch(() => !stale && setFailed(true));
    return () => { stale = true; };
  }, [selectedId, version]);

  const nameOf = (id: number) => labelOf(accounts.find((a) => a.id === id), id);

  async function copy(ref: string) {
    try {
      await navigator.clipboard.writeText(ref);
      setCopied(ref);
      setTimeout(() => setCopied(''), 2000);
    } catch { /* clipboard unavailable: reference stays selectable */ }
  }

  const q = query.trim().toLowerCase();
  const shown = rows?.filter((r) => (type === 'all' || r.direction === type) && r.transaction_id.toLowerCase().includes(q)) ?? [];

  return (
    <section id="history" tabIndex={-1} className="card" aria-labelledby="history-h" aria-busy={rows === null && !failed}>
      <CardHead icon="clock" id="history-h" title="Transaction History" subtitle="Your recent transactions">
        {rows && rows.length > 0 && (
          <div className="filters">
            <div className="search">
              <label htmlFor="hist-q" className="sr-only">Search by reference</label>
              <Icon name="search" size={18} />
              <input id="hist-q" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by reference (e.g. TXN-…)" />
            </div>
            <div>
              <label htmlFor="hist-type" className="sr-only">Filter by type</label>
              <select id="hist-type" value={type} onChange={(e) => setType(e.target.value as typeof type)}>
                <option value="all">All Transactions</option>
                <option value="deposit">Deposits</option>
                <option value="sent">Sent</option>
                <option value="received">Received</option>
              </select>
            </div>
          </div>
        )}
      </CardHead>
      <p className="sr-only" role="status">{copied ? 'Reference copied' : ''}</p>
      {failed && <p className="error">Couldn't load history</p>}
      {!failed && rows === null && (
        <div className="skeleton" aria-label="Loading history" role="status">
          <span /><span /><span />
        </div>
      )}
      {rows?.length === 0 && <p className="muted empty">No transactions yet</p>}
      {rows && rows.length > 0 && shown.length === 0 && <p className="muted empty">No matching transactions</p>}
      {shown.length > 0 && (
        <div className="table-wrap" role="region" aria-label="Transactions" tabIndex={0}>
          <table className="tx">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Type</th>
                <th scope="col">Date &amp; Time</th>
                <th scope="col">Reference</th>
                <th scope="col" className="num">Amount</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r, i) => {
                const out = r.direction === 'sent';
                const label = r.direction === 'deposit' ? 'Deposit' : out ? 'Sent' : 'Received';
                const other = r.direction === 'sent' ? `to ${nameOf(r.to)}` : r.direction === 'received' ? `from ${nameOf(r.from!)}` : '';
                return (
                  <tr key={r.transaction_id}>
                    <td className="muted">{i + 1}</td>
                    <td>
                      <span className={`pill ${out ? 'bad' : 'good'}${r.direction === 'received' ? ' in' : ''}`}>
                        <Icon name={r.direction === 'deposit' ? 'download' : 'arrow-up-right'} size={14} />
                        {label}
                      </span>
                      {other && <small className="muted who">{other}</small>}
                    </td>
                    <td className="nowrap">{new Date(r.created_at).toLocaleString()}</td>
                    <td>
                      <span className="ref">{r.transaction_id}</span>{' '}
                      <button type="button" className="copy" aria-label={`Copy reference ${r.transaction_id}`} onClick={() => copy(r.transaction_id)}>
                        <Icon name={copied === r.transaction_id ? 'check' : 'copy'} size={16} />
                      </button>
                    </td>
                    <td className="num">
                      <strong className={`amount ${out ? 'sent' : 'received'}`}>
                        {out ? '−' : '+'}{formatRupees(r.amount)}
                      </strong>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
