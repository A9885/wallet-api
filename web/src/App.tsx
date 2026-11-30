import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import Accounts from './Accounts';
import Deposit from './Deposit';
import Header from './Header';
import Transfer from './Transfer';
import type { Account, Audit } from './types';

export default function App() {
  const [audit, setAudit] = useState<Audit | null>(null);
  const [auditFailed, setAuditFailed] = useState(false);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [toast, setToast] = useState('');

  // Re-fetch everything from the server; balances are never computed in the browser.
  const refresh = useCallback(async () => {
    const [a, l] = await Promise.allSettled([api<Audit>('GET', '/audit'), api<Account[]>('GET', '/accounts')]);
    setAudit(a.status === 'fulfilled' ? a.value : null);
    setAuditFailed(a.status === 'rejected');
    if (l.status === 'fulfilled') setAccounts(l.value);
    setAccountsFailed(l.status === 'rejected');
  }, []);

  const done = (msg: string) => {
    setToast(msg);
    void refresh();
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  return (
    <div className="page">
      <Header audit={audit} failed={auditFailed} />
      <div className="cols">
        <Accounts
          accounts={accounts}
          loadError={accountsFailed}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onReload={() => void refresh()}
          onCreated={(account) => {
            setSelectedId(account.id);
            setToast('Account created');
            void refresh();
          }}
        />
        <div className="stack">
          <Deposit
            account={accounts?.find((a) => a.id === selectedId)}
            onDone={done}
          />
          <Transfer accounts={accounts ?? []} selectedId={selectedId} onDone={done} />
        </div>
      </div>
      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  );
}
