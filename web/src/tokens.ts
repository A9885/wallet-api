// Account tokens live only in sessionStorage (one JSON map: account id -> token).
// Every access is guarded: with storage blocked the app still works, accounts just show as "not available".
const KEY = 'wallet.tokens';

function read(): Record<string, string> {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function write(m: Record<string, string>) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(m));
    return true;
  } catch {
    return false;
  }
}

export const getToken = (id: number): string | undefined => {
  const t = read()[id];
  return typeof t === 'string' && t ? t : undefined;
};
export const heldIds = (): number[] => Object.keys(read()).map(Number).filter((n) => getToken(n));
export const setToken = (id: number, token: string) => write({ ...read(), [id]: token });

/** Forgets a rejected token and tells the app so the account shows as unavailable. */
export function dropToken(id: number) {
  const m = read();
  delete m[id];
  write(m);
  window.dispatchEvent(new Event('wallet-tokens'));
}
