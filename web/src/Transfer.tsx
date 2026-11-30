import { useEffect, useRef, useState, type FormEvent } from 'react';
import { accountName } from './api';
import { formatRupees, parseRupees } from './money';
import type { Account, TransferResponse } from './types';
import { useMutation } from './useMutation';

interface Props {
  accounts: Account[];
  selectedId: number | null;
  onDone: (msg: string) => void;
}

export default function Transfer({ accounts, selectedId, onDone }: Props) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState('');
  const m = useMutation<TransferResponse>();
  const sent = useRef({ paise: 0, to: '' });

  // From follows the selected account.
  useEffect(() => {
    if (selectedId !== null) setFrom(String(selectedId));
  }, [selectedId]);

  const byId = (id: string) => accounts.find((a) => a.id === Number(id));

  function finish(res: TransferResponse | undefined) {
    if (!res) return;
    setText('');
    onDone(`Sent ${formatRupees(sent.current.paise)} to ${sent.current.to} · Ref ${res.transaction_id}`);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const a = byId(from);
    const b = byId(to);
    if (!a || !b) return setFieldError('Choose both accounts');
    if (a.id === b.id) return setFieldError('From and To must be different accounts');
    const parsed = parseRupees(text);
    if ('error' in parsed) return setFieldError(parsed.error);
    setFieldError('');
    sent.current = { paise: parsed.paise, to: accountName(b) };
    finish(await m.submit('/transfers', { from: a.id, to: b.id, amount: parsed.paise }, {
      insufficient: accountName(a),
      limit: accountName(b),
    }));
  }

  const err = fieldError || m.error;
  const options = (
    <>
      <option value="">Choose…</option>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>{accountName(a)} (ID {a.id})</option>
      ))}
    </>
  );

  return (
    <section className="card" aria-labelledby="transfer-h">
      <h2 id="transfer-h">Transfer</h2>
      {accounts.length < 2 ? (
        <p className="muted">Create at least two accounts to transfer</p>
      ) : (
        <form onSubmit={submit} noValidate>
          <div className="field">
            <label htmlFor="tr-from">From</label>
            <select id="tr-from" value={from} onChange={(e) => { setFrom(e.target.value); setFieldError(''); m.clear(); }}>{options}</select>
          </div>
          <div className="field">
            <label htmlFor="tr-to">To</label>
            <select id="tr-to" value={to} onChange={(e) => { setTo(e.target.value); setFieldError(''); m.clear(); }}>{options}</select>
          </div>
          <div className="field">
            <label htmlFor="tr-amount">Amount (₹)</label>
            <input
              id="tr-amount"
              inputMode="decimal"
              value={text}
              onChange={(e) => { setText(e.target.value); setFieldError(''); m.clear(); }}
              placeholder="200.00"
              aria-invalid={!!err}
              aria-describedby={err ? 'tr-err' : undefined}
            />
            {err && <p className="error" id="tr-err">{err}</p>}
          </div>
          <div className="row">
            <button type="submit" disabled={m.pending}>{m.pending ? 'Sending…' : 'Send'}</button>
            {m.canRetry && <button type="button" className="secondary" disabled={m.pending} onClick={async () => finish(await m.retry())}>Retry</button>}
          </div>
        </form>
      )}
    </section>
  );
}
