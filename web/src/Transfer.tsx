import { useRef, useState, type FormEvent } from 'react';
import CardHead from './CardHead';
import Icon from './Icon';
import { accountName, initials, labelOf } from './api';
import { formatRupees, parseRupees } from './money';
import type { Account, TransferResponse } from './types';
import { useMutation } from './useMutation';

interface Props {
  from: Account; // the selected account; fixed, not editable
  accounts: Account[];
  onDone: (msg: string) => void;
}

const NO_TO = 'Choose who to send to';

export default function Transfer({ from, accounts, onDone }: Props) {
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState('');
  const m = useMutation<TransferResponse>();
  const sent = useRef({ paise: 0, to: '' });
  const others = accounts.filter((a) => a.id !== from.id);

  function finish(res: TransferResponse | undefined) {
    if (!res) return;
    setText('');
    onDone(`Sent ${formatRupees(sent.current.paise)} to ${sent.current.to} · Ref ${res.transaction_id}`);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const b = accounts.find((a) => a.id === Number(to));
    if (!b) return setFieldError(NO_TO);
    if (b.id === from.id) return setFieldError('Choose a different account');
    const parsed = parseRupees(text);
    if ('error' in parsed) return setFieldError(parsed.error);
    setFieldError('');
    sent.current = { paise: parsed.paise, to: accountName(b) };
    finish(await m.submit('/transfers', { from: from.id, to: b.id, amount: parsed.paise }, {
      insufficient: accountName(from),
      limit: accountName(b),
    }, from.id));
  }

  const err = fieldError || m.error;
  const toBad = fieldError === NO_TO;
  return (
    <section id="transfer-card" className="card" aria-labelledby="transfer-h">
      <CardHead icon="swap" id="transfer-h" title="Transfer" subtitle="Send money to another account" />
      {others.length === 0 ? (
        <p className="muted">Create another account to transfer</p>
      ) : (
        <form onSubmit={submit} noValidate>
          <div className="two">
            <div className="field">
              <label htmlFor="tr-from">From</label>
              <div className="from-wrap">
                <span className="avatar sm" aria-hidden="true">{initials(from)}</span>
                <input id="tr-from" readOnly value={`${labelOf(from)} (${from.balance === undefined ? '—' : formatRupees(from.balance)})`} />
              </div>
            </div>
            <div className="field">
              <label htmlFor="tr-to">To</label>
              <select id="tr-to" aria-invalid={toBad} aria-describedby={toBad ? 'tr-err' : undefined} value={to} onChange={(e) => { setTo(e.target.value); setFieldError(''); m.clear(); }}>
                <option value="">Choose account…</option>
                {others.map((a) => (
                  <option key={a.id} value={a.id}>{labelOf(a)}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="tr-amount">Amount (₹)</label>
            <div className="amount-wrap">
              <span className="prefix" aria-hidden="true">₹</span>
              <input
                id="tr-amount"
                inputMode="decimal"
                value={text}
                onChange={(e) => { setText(e.target.value); setFieldError(''); m.clear(); }}
                placeholder="200.00"
                aria-invalid={!!err && !toBad}
                aria-describedby={err && !toBad ? 'tr-err' : undefined}
              />
            </div>
            {err && <p className="error" id="tr-err">{err}</p>}
          </div>
          <div className="row">
            <button type="submit" className="cta" disabled={m.pending}>{m.pending ? 'Sending…' : <><Icon name="send" /> Send Money</>}</button>
            {m.canRetry && <button type="button" className="secondary" disabled={m.pending} onClick={async () => finish(await m.retry())}>Retry</button>}
          </div>
        </form>
      )}
    </section>
  );
}
