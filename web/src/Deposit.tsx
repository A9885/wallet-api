import { useRef, useState, type FormEvent } from 'react';
import CardHead from './CardHead';
import Icon from './Icon';
import { accountName } from './api';
import { formatRupees, parseRupees } from './money';
import type { Account, DepositResponse } from './types';
import { useMutation } from './useMutation';

const QUICK = [100, 500, 1000];

export default function Deposit({ account, onDone }: { account: Account; onDone: (msg: string) => void }) {
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState('');
  const m = useMutation<DepositResponse>();
  const sent = useRef(0); // paise of the request in flight, so Retry reports the original amount

  function finish(res: DepositResponse | undefined, paise: number) {
    if (!res) return;
    setText('');
    onDone(`Deposited ${formatRupees(paise)} · Ref ${res.transaction_id}`);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const parsed = parseRupees(text);
    if ('error' in parsed) {
      setFieldError(parsed.error);
      return;
    }
    setFieldError('');
    sent.current = parsed.paise;
    const n = accountName(account);
    finish(await m.submit(`/accounts/${account.id}/deposit`, { amount: parsed.paise }, { insufficient: n, limit: n }, account.id), parsed.paise);
  }

  async function retry() {
    finish(await m.retry(), sent.current);
  }

  const err = fieldError || m.error;
  return (
    <section id="deposit-card" className="card" aria-labelledby="deposit-h">
      <CardHead icon="download" id="deposit-h" title="Deposit" subtitle="Add money to your wallet" />
      <form onSubmit={submit} noValidate>
        <div className="field">
          <label htmlFor="dep-amount">Amount (₹)</label>
          <div className="amount-wrap">
            <span className="prefix" aria-hidden="true">₹</span>
            <input
              id="dep-amount"
              inputMode="decimal"
              value={text}
              onChange={(e) => { setText(e.target.value); setFieldError(''); m.clear(); }}
              placeholder="500.00"
              aria-invalid={!!err}
              aria-describedby={err ? 'dep-err' : undefined}
            />
          </div>
          <div className="chips" role="group" aria-label="Quick amounts">
            {QUICK.map((v) => (
              <button
                key={v}
                type="button"
                className={`chip${text === String(v) ? ' on' : ''}`}
                aria-label={`Set amount to ${formatRupees(v * 100)}`}
                aria-pressed={text === String(v)}
                onClick={() => { setText(String(v)); setFieldError(''); m.clear(); }}
              >
                {formatRupees(v * 100).replace('.00', '')}
              </button>
            ))}
          </div>
          {err && <p className="error" id="dep-err">{err}</p>}
        </div>
        <div className="row">
          <button type="submit" className="cta" disabled={m.pending}>{m.pending ? 'Depositing…' : <>Deposit Money <Icon name="arrow-right" /></>}</button>
          {m.canRetry && <button type="button" className="secondary" disabled={m.pending} onClick={retry}>Retry</button>}
        </div>
      </form>
    </section>
  );
}
