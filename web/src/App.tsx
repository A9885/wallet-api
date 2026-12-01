import { useCallback, useEffect, useRef, useState } from 'react';
import { accountName, api, initials } from './api';
import Panel from './Panel';
import Sidebar from './Sidebar';
import { getToken, heldIds } from './tokens';
import TokenNotice from './TokenNotice';
import UnlockAccount from './UnlockAccount';
import type { Account, Audit } from './types';

/** Reads ?account=N; anything that is not a positive integer counts as "none". */
function idFromUrl(): number | null {
  const n = Number(new URLSearchParams(location.search).get('account'));
  return Number.isInteger(n) && n > 0 ? n : null;
}

export default function App() {
  const [audit, setAudit] = useState<Audit | null>(null);
  const [auditFailed, setAuditFailed] = useState(false);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [accountsFailed, setAccountsFailed] = useState(false);
  const [urlId, setUrlId] = useState(idFromUrl);
  const [version, setVersion] = useState(0);
  const [toast, setToast] = useState('');
  const [newToken, setNewToken] = useState<string | null>(null); // shown once, never persisted here
  const seq = useRef(0);

  // Unknown or missing id in the URL falls back to the first account.
  const selectedId = accounts?.find((a) => a.id === urlId)?.id ?? accounts?.[0]?.id ?? null;

  const account = accounts?.find((a) => a.id === selectedId);

  // Re-fetch everything from the server; balances are never computed in the browser.
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    setVersion((v) => v + 1);
    const [a, l] = await Promise.allSettled([api<Audit>('GET', '/audit'), api<Account[]>('GET', '/accounts')]);
    // The list is public (name only); each held account's balance comes from its own authenticated GET.
    let list = l.status === 'fulfilled' ? l.value : null;
    if (list) {
      const held = heldIds().filter((id) => list!.some((x) => x.id === id));
      const own = await Promise.allSettled(held.map((id) => api<Account>('GET', `/accounts/${id}`, { auth: id })));
      const full = new Map(own.flatMap((r) => (r.status === 'fulfilled' ? [[r.value.id, r.value] as const] : [])));
      list = list.map((x) => full.get(x.id) ?? { id: x.id, name: x.name });
    }
    if (mine !== seq.current) return; // a newer refresh superseded this one
    setAudit(a.status === 'fulfilled' ? a.value : null);
    setAuditFailed(a.status === 'rejected');
    if (list) setAccounts(list);
    setAccountsFailed(l.status === 'rejected');
  }, []);

  const done = (msg: string) => {
    setToast(msg);
    void refresh();
  };

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A rejected token was dropped: reload so that account shows as unavailable.
  useEffect(() => {
    const onDrop = () => void refresh();
    window.addEventListener('wallet-tokens', onDrop);
    return () => window.removeEventListener('wallet-tokens', onDrop);
  }, [refresh]);

  useEffect(() => {
    const onPop = () => setUrlId(idFromUrl());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Keep the URL in step with the effective selection (fixes invalid ids, no history entry).
  useEffect(() => {
    if (!accounts || idFromUrl() === selectedId) return;
    history.replaceState(null, '', selectedId === null ? location.pathname : `?account=${selectedId}`);
  }, [accounts, selectedId]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  function select(id: number) {
    if (id === selectedId) return;
    history.pushState(null, '', `?account=${id}`);
    setUrlId(id);
  }

  return (
    <div className="app">
      <Sidebar
        accounts={accounts}
        loadError={accountsFailed}
        selectedId={selectedId}
        audit={audit}
        auditFailed={auditFailed}
        onSelect={select}
        onReload={() => void refresh()}
        onCreated={(account, token) => {
          setNewToken(token);
          setAccounts((list) => [...(list ?? []), account]);
          history.pushState(null, '', `?account=${account.id}`);
          setUrlId(account.id);
          setToast('Account created');
          void refresh();
        }}
      />
      <main className="main">
        <header className="topbar">
          <div>
            <h1>Hello, {account ? accountName(account) : 'there'} <span aria-hidden="true">👋</span></h1>
            <p className="muted">Manage your money, deposit, transfer, and track your transactions.</p>
          </div>
          {account && <span className="top-avatar" aria-hidden="true">{initials(account)}</span>}
        </header>
        {accounts?.length === 0 && <p className="muted">Create your first account</p>}
        {newToken && <TokenNotice token={newToken} onClose={() => setNewToken(null)} />}
        {account && !getToken(account.id) && (
          <UnlockAccount key={account.id} id={account.id} onUnlocked={() => done('Account unlocked')} />
        )}
        {account && getToken(account.id) && (
          <Panel key={account.id} account={account} accounts={accounts ?? []} version={version} onDone={done} />
        )}
      </main>
      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  );
}
