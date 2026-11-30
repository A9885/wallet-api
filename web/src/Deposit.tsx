import { useState, type FormEvent } from 'react';
import { accountName } from './api';
import { formatRupees, parseRupees } from './money';
import type { Account, DepositResponse } from './types';
import { useMutation } from './useMutation';

export default function Deposit({ account, onDone }: { account: Account | undefined; onDone: (msg: string) => void }) {
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState('');
  const m = useMutation<DepositResponse>();

  function finish(res: DepositResponse | undefined, paise: number) {
    if (!res) return;
    setText('');
    onDone(`Deposited ${formatRupees(paise)} · Ref ${res.transaction_id}`);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!account) return;
    const parsed = parseRupees(text);
    if ('error' in parsed) {
      setFieldError(parsed.error);
      return;
    }
    setFieldError('');
    const n = accountName(account);
    finish(await m.submit(`/accounts/${account.id}/deposit`, { amount: parsed.paise }, { insufficient: n, limit: n }), parsed.paise);
  }

  async function retry() {
    const parsed = parseRupees(text);
    if ('paise' in parsed) finish(await m.retry(), parsed.paise);
  }

  const err = fieldError || m.error;
  return (
    <section className="card" aria-labelledby="deposit-h">
      <h2 id="deposit-h">Deposit</h2>
      {!account ? (
        <p className="muted">Select an account to deposit into</p>
      ) : (
        <form onSubmit={submit} noValidate>
          <p>Into <strong>{accountName(account)}</strong> <span className="muted">(ID {account.id})</span></p>
          <div className="field">
            <label htmlFor="dep-amount">Amount (₹)</label>
            <input
              id="dep-amount"
              inputMode="decimal"
              value={text}
              onChange={(e) => { setText(e.target.value); setFieldError(''); }}
              placeholder="500.00"
              aria-invalid={!!err}
              aria-describedby={err ? 'dep-err' : undefined}
            />
            {err && <p className="error" id="dep-err">{err}</p>}
          </div>
          <div className="row">
            <button type="submit" disabled={m.pending}>{m.pending ? 'Depositing…' : 'Deposit'}</button>
            {m.canRetry && <button type="button" className="secondary" disabled={m.pending} onClick={retry}>Retry</button>}
          </div>
        </form>
      )}
    </section>
  );
}
