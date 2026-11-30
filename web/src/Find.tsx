import { useState, type FormEvent } from 'react';
import CardHead from './CardHead';
import Icon from './Icon';
import { ApiError, api, labelOf } from './api';
import { formatRupees } from './money';
import type { Account, Transaction } from './types';

const REF = /^TXN-[0-9A-HJKMNP-TV-Z]{26}$/;

export default function Find({ accounts }: { accounts: Account[] }) {
  const [ref, setRef] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [tx, setTx] = useState<Transaction | null>(null);

  const nameOf = (id: number) => labelOf(accounts.find((a) => a.id === id), id);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const value = ref.trim();
    setTx(null);
    if (!value) return setError('Enter a reference, e.g. TXN-…');
    if (!REF.test(value)) return setError("That doesn't look like a transaction reference (TXN-…)");
    setError('');
    setPending(true);
    try {
      setTx(await api<Transaction>('GET', `/transfers/${encodeURIComponent(value)}`));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setError('No transaction found with that reference');
      else if (err instanceof ApiError) setError(err.message);
      else setError("Couldn't reach the server");
    } finally {
      setPending(false);
    }
  }

  return (
    <section id="find-card" className="card" aria-labelledby="find-h">
      <CardHead icon="search" id="find-h" title="Find a transfer" subtitle="Look up any transaction by its reference" />
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="find-ref">Reference</label>
          <div className="row nowrap-row">
          <input
            id="find-ref"
            value={ref}
            onChange={(e) => { setRef(e.target.value); setError(''); }}
            placeholder="TXN-…"
            aria-invalid={!!error}
            aria-describedby={error ? 'find-err' : undefined}
          />
          <button type="submit" disabled={pending}>{pending ? 'Searching…' : <><Icon name="search" size={18} /> Find</>}</button>
          </div>
          {error && <p className="error" id="find-err">{error}</p>}
        </div>
      </form>
      {tx && (
        <dl className="receipt" aria-label="Receipt">
          <dt>Type</dt><dd>{tx.type === 'DEPOSIT' ? 'Deposit' : 'Transfer'}</dd>
          <dt>From</dt><dd>{tx.from_id === null ? '—' : nameOf(tx.from_id)}</dd>
          <dt>To</dt><dd>{nameOf(tx.to_id)}</dd>
          <dt>Amount</dt><dd>{formatRupees(tx.amount_paise)}</dd>
          <dt>Time</dt><dd>{new Date(tx.created_at).toLocaleString()}</dd>
          <dt>Reference</dt><dd className="ref">{tx.transaction_id}</dd>
        </dl>
      )}
    </section>
  );
}
