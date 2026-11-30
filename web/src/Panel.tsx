import { accountName } from './api';
import Deposit from './Deposit';
import { formatRupees } from './money';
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
      <header className="card wallet-head">
        <h2>{accountName(account)}'s wallet</h2>
        <p className="big">{formatRupees(account.balance)}</p>
        <p className="muted">Account #{account.id}</p>
      </header>
      <Deposit account={account} onDone={onDone} />
      <Transfer from={account} accounts={accounts} onDone={onDone} />
      <History accounts={accounts} selectedId={account.id} version={version} />
      <Find accounts={accounts} />
    </div>
  );
}
