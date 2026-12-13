import { lineTotal } from "./money.ts";
import type { DayTotals, DebtBalance, Expense, Movement, Product, ProductSales } from "./types.ts";
import { round3 } from "./stock.ts";

export interface Totals {
  sales: number;
  purchases: number;
  cogs: number;
  profit: number;
  losses: number;
  expenses: number;
  net: number;
  /** Sales whose purchase cost is unknown: excluded from profit, never costed at 0. */
  unknown_cost_sales: number;
  unknown_cost_count: number;
  /** Loss lines whose cost is unknown: excluded from losses. */
  unknown_cost_losses: number;
}

export interface TopProduct {
  product_id: string;
  name: string;
  qty: number;
  unit: string;
  sales: number;
}

export interface SummaryFigures extends Totals {
  has_activity: boolean;
  top_products: TopProduct[];
  /** Sale lines in the period, net of cancellations. */
  sales_count: number;
  restock: Array<{ product_id: string; name: string; qty: number; unit: string }>;
  /** Products whose projected stock is below zero (sales are accepted; the seller must check). */
  negative_stock: Array<{ product_id: string; name: string; qty: number; unit: string }>;
  sales_by_day: Array<{ date: string; sales: number }>;
  missing_prices: number;
  debts: { owed_to_us: number; we_owe: number };
  previous: { sales: number; has_activity: boolean };
}

const ZERO: Totals = {
  sales: 0, purchases: 0, cogs: 0, profit: 0, losses: 0, expenses: 0, net: 0,
  unknown_cost_sales: 0, unknown_cost_count: 0, unknown_cost_losses: 0,
};

/**
 * Totals of a set of journal rows. A cancellation is stored with the original type and a
 * negated quantity, so plain sums already net out cancelled movements.
 * `missing` counts sale lines without a price (profit may be under-estimated).
 */
export function computeTotals(movements: Movement[], expenses: Expense[]): Totals & { missing: number } {
  const t = { ...ZERO, missing: 0 };
  for (const m of movements) {
    const qty = Math.abs(m.qty);
    const sign = m.qty < 0 ? -1 : 1;
    if (m.type === "out") {
      const sold = -m.qty; // positive for a sale, negative for a cancelled sale
      if (m.unit_price === null) t.missing += sold > 0 ? 1 : -1;
      const line = Math.sign(sold) * lineTotal(Math.abs(sold), m.unit_price ?? 0);
      t.sales += line;
      if (m.unit_cost === null) {
        t.unknown_cost_sales += line;
        t.unknown_cost_count += Math.sign(sold);
      } else {
        t.cogs += Math.sign(sold) * lineTotal(Math.abs(sold), m.unit_cost);
      }
    } else if (m.type === "in") {
      t.purchases += sign * lineTotal(qty, m.unit_price ?? m.unit_cost ?? 0);
    } else if (m.type === "loss") {
      if (m.unit_cost === null) t.unknown_cost_losses += -Math.sign(m.qty);
      else t.losses += -Math.sign(m.qty) * lineTotal(qty, m.unit_cost);
    }
  }
  for (const e of expenses) t.expenses += e.amount;
  t.profit = t.sales - t.unknown_cost_sales - t.cogs; // known-cost sales only
  t.unknown_cost_count = Math.max(t.unknown_cost_count, 0);
  t.unknown_cost_losses = Math.max(t.unknown_cost_losses, 0);
  t.net = t.profit - t.losses - t.expenses;
  t.missing = Math.max(t.missing, 0);
  return t;
}

export function topProducts(movements: Movement[], products: Product[], limit = 3): TopProduct[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const acc = new Map<string, { qty: number; sales: number }>();
  for (const m of movements) {
    if (m.type !== "out") continue;
    const cur = acc.get(m.product_id) ?? { qty: 0, sales: 0 };
    const sold = -m.qty;
    cur.qty = round3(cur.qty + sold);
    cur.sales += Math.sign(sold) * lineTotal(Math.abs(sold), m.unit_price ?? 0);
    acc.set(m.product_id, cur);
  }
  const rows: TopProduct[] = [];
  for (const [id, v] of acc) {
    const p = byId.get(id);
    if (p && v.qty > 0) rows.push({ product_id: id, name: p.name, unit: p.unit, qty: v.qty, sales: v.sales });
  }
  return rows.sort((a, b) => b.sales - a.sales || b.qty - a.qty || a.name.localeCompare(b.name)).slice(0, limit);
}

export function salesByDay(movements: Movement[]): Array<{ date: string; sales: number }> {
  const acc = new Map<string, number>();
  for (const m of movements) {
    if (m.type !== "out") continue;
    const sold = -m.qty;
    acc.set(m.business_date, (acc.get(m.business_date) ?? 0) + Math.sign(sold) * lineTotal(Math.abs(sold), m.unit_price ?? 0));
  }
  return [...acc.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, sales]) => ({ date, sales }));
}

export function restockList(products: Product[], stock: Map<string, number>) {
  return products
    .filter((p) => p.threshold !== null && (stock.get(p.id) ?? 0) <= p.threshold)
    .map((p) => ({ product_id: p.id, name: p.name, qty: round3(stock.get(p.id) ?? 0), unit: p.unit }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function debtTotals(balances: DebtBalance[]): { owed_to_us: number; we_owe: number } {
  const out = { owed_to_us: 0, we_owe: 0 };
  for (const b of balances) if (b.balance > 0) out[b.direction] += b.balance;
  return out;
}

export function buildFigures(input: {
  movements: Movement[];
  expenses: Expense[];
  previousMovements: Movement[];
  previousExpenses: Expense[];
  products: Product[];
  stock: Map<string, number>;
  debts: DebtBalance[];
}): SummaryFigures {
  const cur = computeTotals(input.movements, input.expenses);
  const prev = computeTotals(input.previousMovements, input.previousExpenses);
  const { missing, ...totals } = cur;
  return {
    ...totals,
    has_activity: input.movements.length > 0 || input.expenses.length > 0,
    top_products: topProducts(input.movements, input.products),
    sales_count: Math.max(0, input.movements.reduce((n, m) => (m.type === "out" ? n + (m.qty < 0 ? 1 : -1) : n), 0)),
    restock: restockList(input.products, input.stock),
    negative_stock: negativeStock(input.products, input.stock),
    sales_by_day: salesByDay(input.movements),
    missing_prices: missing,
    debts: debtTotals(input.debts),
    previous: { sales: prev.sales, has_activity: input.previousMovements.length > 0 || input.previousExpenses.length > 0 },
  };
}

export function negativeStock(products: Product[], stock: Map<string, number>) {
  return products
    .filter((p) => round3(stock.get(p.id) ?? 0) < 0)
    .map((p) => ({ product_id: p.id, name: p.name, qty: round3(stock.get(p.id) ?? 0), unit: p.unit }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Best sellers from per-product sums (qty already rounded to 3 decimals). Same ranking as `topProducts`. */
export function rankTopProducts(sums: ProductSales[], products: Product[], limit = 3): TopProduct[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const rows: TopProduct[] = [];
  for (const v of sums) {
    const p = byId.get(v.product_id);
    if (p && v.qty > 0) rows.push({ product_id: v.product_id, name: p.name, unit: p.unit, qty: v.qty, sales: v.sales });
  }
  return rows.sort((a, b) => b.sales - a.sales || b.qty - a.qty || a.name.localeCompare(b.name)).slice(0, limit);
}

/**
 * Same figures as `buildFigures`, read from the materialized daily totals (ADR-0001) instead of the journal.
 * `buildFigures` stays the oracle: the equivalence test proves both are equal.
 */
export function figuresFromProjections(input: {
  days: DayTotals[];
  previousDays: DayTotals[];
  productSales: ProductSales[];
  products: Product[];
  stock: Map<string, number>;
  debts: DebtBalance[];
}): SummaryFigures {
  const sum = (rows: DayTotals[], f: (d: DayTotals) => number) => rows.reduce((t, d) => t + f(d), 0);
  const days = input.days;
  const sales = sum(days, (d) => d.sales);
  const cogs = sum(days, (d) => d.cogs);
  const unknownCostSales = sum(days, (d) => d.unknown_cost_sales);
  const losses = sum(days, (d) => d.losses);
  const expenses = sum(days, (d) => d.expenses);
  const profit = sales - unknownCostSales - cogs;
  return {
    sales,
    purchases: sum(days, (d) => d.purchases),
    cogs,
    profit,
    losses,
    expenses,
    net: profit - losses - expenses,
    unknown_cost_sales: unknownCostSales,
    unknown_cost_count: Math.max(sum(days, (d) => d.unknown_cost_count), 0),
    unknown_cost_losses: Math.max(sum(days, (d) => d.unknown_cost_losses), 0),
    has_activity: sum(days, (d) => d.movement_rows + d.expense_rows) > 0,
    top_products: rankTopProducts(input.productSales.map((r) => ({ ...r, qty: round3(r.qty) })), input.products),
    sales_count: Math.max(0, sum(days, (d) => d.sales_count)),
    restock: restockList(input.products, input.stock),
    negative_stock: negativeStock(input.products, input.stock),
    sales_by_day: days.filter((d) => d.out_rows > 0).map((d) => ({ date: d.business_date, sales: d.sales })),
    missing_prices: Math.max(sum(days, (d) => d.missing_prices), 0),
    debts: debtTotals(input.debts),
    previous: {
      sales: sum(input.previousDays, (d) => d.sales),
      has_activity: sum(input.previousDays, (d) => d.movement_rows + d.expense_rows) > 0,
    },
  };
}
