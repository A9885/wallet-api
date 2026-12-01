import { useState } from 'react';

/** Shows a new account's token once. The value sits in a read-only field (not page text) and is never logged. */
export default function TokenNotice({ token, onClose }: { token: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch { /* clipboard unavailable: select the field and copy by hand */ }
  }

  return (
    <section className="card token-notice" aria-labelledby="token-h">
      <h2 id="token-h">Save your account token</h2>
      <p>This token won't be shown again. Anyone with it can use this account, and the server can't show it to you later.</p>
      <div className="row">
        <label htmlFor="new-token" className="sr-only">Account token</label>
        <input id="new-token" readOnly value={token} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
        <button type="button" className="secondary" onClick={onClose}>Dismiss</button>
      </div>
      <p className="sr-only" role="status">{copied ? 'Token copied' : ''}</p>
    </section>
  );
}
