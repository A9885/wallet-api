export const MAX_AMOUNT = 100_000_000; // paise, API limit per deposit/transfer

export const formatRupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Parses typed rupees ("500", "12.5") into integer paise, or returns an error message. */
export function parseRupees(text: string): { paise: number } | { error: string } {
  const s = text.trim();
  if (s === '') return { error: 'Enter an amount' };
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: 'Use a positive amount with at most 2 decimal places' };
  const paise = Math.round(Number(s) * 100);
  if (paise < 1) return { error: 'Amount must be more than ₹0.00' };
  if (paise > MAX_AMOUNT) return { error: `Amount can be at most ${formatRupees(MAX_AMOUNT)}` };
  return { paise };
}
