import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import Header from './Header';
import type { Audit } from './types';

export default function App() {
  const [audit, setAudit] = useState<Audit | null>(null);
  const [auditFailed, setAuditFailed] = useState(false);
  const [toast, setToast] = useState('');

  const refresh = useCallback(async () => {
    try {
      setAudit(await api<Audit>('GET', '/audit'));
      setAuditFailed(false);
    } catch {
      setAuditFailed(true);
    }
  }, []);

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
      <div className="toast-region" role="status" aria-live="polite">
        {toast && <div className="toast">{toast}</div>}
      </div>
    </div>
  );
}
