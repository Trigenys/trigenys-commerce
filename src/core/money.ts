/** Money and quantity formatting. XAF has no minor unit: amounts are integers. */

export function formatXaf(amount: number): string {
  const rounded = Math.round(amount);
  const sign = rounded < 0 ? "-" : "";
  const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${sign}${digits} XAF`;
}

export function formatSigned(amount: number): string {
  return amount > 0 ? `+${formatXaf(amount)}` : formatXaf(amount);
}

/** Quantity with up to 3 decimals, comma as decimal separator ("2,5"). */
export function formatQty(qty: number): string {
  const r = Math.round(qty * 1000) / 1000;
  return String(r).replace(".", ",");
}

export function lineTotal(qty: number, unitPrice: number): number {
  return Math.round(qty * unitPrice);
}
