import type { Audit } from './types';

export default function Header({ audit, failed }: { audit: Audit | null; failed: boolean }) {
  const ok = audit?.ok === true;
  return (
    <header className="header">
      <h1>Wallet</h1>
      {audit && (
        <span className={`badge ${ok ? 'good' : 'bad'}`}>{ok ? 'Books balanced' : 'Audit failed'}</span>
      )}
      {!audit && failed && <span className="badge bad">Audit unavailable</span>}
    </header>
  );
}
