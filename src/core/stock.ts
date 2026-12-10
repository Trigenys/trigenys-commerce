import { DomainError } from "./errors.ts";
import { closestCandidates, nameKey } from "./normalize.ts";
import type { Movement, MovementType, Product, StockLine } from "./types.ts";

/** Stock is a projection of the journal: the sum of signed deltas per product. */
export function projectStock(movements: Iterable<Pick<Movement, "product_id" | "qty">>): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of movements) out.set(m.product_id, round3((out.get(m.product_id) ?? 0) + m.qty));
  return out;
}

/** Units that measure (weight, volume, length) take decimals; any other unit is counted in whole units. */
const MEASURE_UNITS = new Set([
  "kg", "kilo", "kilos", "kilogramme", "kilogrammes", "g", "gramme", "grammes", "mg", "t", "tonne", "tonnes",
  "l", "litre", "litres", "cl", "dl", "ml", "m", "metre", "metres", "cm", "mm", "m2", "m3",
]);

export function isDivisible(unit: string): boolean {
  return MEASURE_UNITS.has(nameKey(unit).split(" ")[0] ?? "");
}

/** 5,7 pièces is refused whatever the client understood; only measure units accept decimals. */
export function assertQtyFitsUnit(name: string, unit: string, qty: number, field: string, productId?: string): void {
  if (Number.isInteger(qty) || isDivisible(unit)) return;
  throw new DomainError("fractional_quantity", 422, `« ${name} » se compte en ${unit} : quantité entière attendue.`, {
    field, ...(productId ? { product_id: productId } : {}), unit, qty,
  });
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function stockLine(p: Product, qty: number): StockLine {
  return {
    product_id: p.id,
    name: p.name,
    qty: round3(qty),
    unit: p.unit,
    threshold: p.threshold,
    below_threshold: p.threshold !== null && qty <= p.threshold,
    negative: qty < 0,
  };
}

/** True when a delta moves stock from above the threshold to at-or-below it. */
export function crossesThreshold(threshold: number | null, before: number, after: number): boolean {
  return threshold !== null && before > threshold && after <= threshold;
}

/**
 * Signed stock delta of a movement request line.
 * `adjust` carries the counted real stock: the delta is derived from the current stock.
 */
export function deltaFor(type: MovementType, qty: number, currentStock: number): number {
  switch (type) {
    case "in":
      return round3(qty);
    case "out":
    case "loss":
      return round3(-qty);
    case "adjust":
      return round3(qty - currentStock);
  }
}

/** Case/accent-insensitive resolution of a name or alias to a product. */
export function resolveProduct(input: string, products: Product[]): Product | null {
  const key = nameKey(input);
  if (!key) return null;
  return products.find((p) => p.keys.includes(key)) ?? null;
}

export function unknownProductError(inputs: string[], products: Product[]): DomainError {
  const unknown = inputs.map((name) => ({
    name,
    candidates: closestCandidates(
      name,
      products.map((p) => ({ id: p.id, name: p.name, keys: p.keys })),
    ),
  }));
  const names = inputs.map((n) => `« ${n} »`).join(", ");
  return new DomainError("unknown_product", 422, `Produit inconnu : ${names}.`, { unknown_products: unknown });
}

/** Units are compared accent- and case-insensitively ("Pièce" == "piece"). */
export function sameUnit(a: string, b: string): boolean {
  return nameKey(a) === nameKey(b);
}
