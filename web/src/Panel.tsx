import { accountName } from './api';
import Deposit from './Deposit';
import { formatRupees } from './money';
import Icon from './Icon';
import { goTo } from './nav';
import Find from './Find';
import History from './History';
import Transfer from './Transfer';
import type { Account } from './types';

interface Props {
  account: Account;
  accounts: Account[];
  version: number; // bumps after every action so history re-fetches
  onDone: (msg: string) => void;
}

// Rendered with key={account.id}, so every form, error and Retry key resets on switch.
export default function Panel({ account, accounts, version, onDone }: Props) {
  return (
    <div className="stack">
      <section className="hero" aria-label="Wallet summary">
        <span className="tile-icon lg"><Icon name="wallet" size={34} /></span>
        <div className="hero-info">
          <h2>{accountName(account)}'s Wallet</h2>
          <p className="big">{formatRupees(account.balance)}</p>
          <p className="muted">Account #{account.id}</p>
        </div>
        <div className="quick">
          <button type="button" className="q-tile primary" onClick={() => goTo('#deposit-card', '#dep-amount')}>
            <Icon name="plus-circle" size={28} /> Deposit
          </button>
          <button type="button" className="q-tile" onClick={() => goTo('#transfer-card', '#tr-amount')}>
            <Icon name="swap" size={28} /> Transfer
          </button>
          <button type="button" className="q-tile" onClick={() => goTo('#find-card', '#find-ref')}>
            <Icon name="search" size={28} /> Find Transfer
          </button>
        </div>
      </section>
      <div className="pair">
        <Deposit account={account} onDone={onDone} />
        <Transfer from={account} accounts={accounts} onDone={onDone} />
      </div>
      <History accounts={accounts} selectedId={account.id} version={version} />
      <Find accounts={accounts} />
    </div>
  );
}
