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

/**
 * "4 pièces", "1,5 pièce", "3 sacs de 50kg", "2 kg". French plural from 2; only the first word of the unit,
 * and only a word (3+ letters, no final s/x/z), so abbreviations such as kg, g, ml stay as they are.
 */
export function formatQtyUnit(qty: number, unit: string): string {
  const plural = Math.abs(qty) >= 2 ? unit.replace(/^(\p{L}{3,})(?=\s|$)/u, (w) => (/[sxz]$/i.test(w) ? w : `${w}s`)) : unit;
  return `${formatQty(qty)} ${plural}`;
}

export function lineTotal(qty: number, unitPrice: number): number {
  return Math.round(qty * unitPrice);
}
