import { classifyExpense } from "./categories.ts";
import { DomainError } from "./errors.ts";
import { lineTotal } from "./money.ts";
import { nameKey } from "./normalize.ts";
import { assertQtyFitsUnit } from "./stock.ts";
import type { DraftLine, OnboardingDraft } from "./types.ts";

/** Superadmin onboarding drafts (ADR-0002, drafts): pure recap of the lines entered so far. */

export type ProductLine = Extract<DraftLine, { type: "product" }>;
/** A line as entered, before Commerce gives it its id. */
export type DraftLineInput = { [T in DraftLine["type"]]: Omit<Extract<DraftLine, { type: T }>, "id"> }[DraftLine["type"]];

export interface DraftProblem {
  line: string;
  code: string;
  message: string;
}

export interface MonthTotals {
  sales: number;
  purchases: number;
  expenses: number;
  salaries: number;
}

export const MAX_DRAFT_LINES = 200;

export function productKeys(p: ProductLine): string[] {
  return [...new Set([p.name, ...p.aliases].map(nameKey).filter(Boolean))];
}

/** Product lines by name key; the first line holding a name keeps it. */
export function draftCatalogue(lines: readonly DraftLine[]): Map<string, ProductLine> {
  const byKey = new Map<string, ProductLine>();
  for (const l of lines) {
    if (l.type !== "product") continue;
    const keys = productKeys(l);
    if (keys.some((k) => byKey.has(k))) continue;
    for (const k of keys) byKey.set(k, l);
  }
  return byKey;
}

/** Errors between lines, in line order; empty means the draft can be committed. */
export function draftProblems(d: Pick<OnboardingDraft, "owner_phone" | "lines">): DraftProblem[] {
  const catalogue = draftCatalogue(d.lines);
  const phones = new Set([d.owner_phone]);
  const problems: DraftProblem[] = [];
  for (const l of d.lines) {
    if (l.type === "product") {
      const holder = productKeys(l).map((k) => catalogue.get(k)).find((p) => p && p !== l);
      if (holder) problems.push({ line: l.id, code: "duplicate_product", message: `« ${l.name} » reprend un nom du produit « ${holder.name} » (${holder.id}).` });
    } else if (l.type === "sale" || l.type === "purchase") {
      const p = catalogue.get(nameKey(l.product));
      if (!p) {
        problems.push({ line: l.id, code: "unknown_product", message: `Produit « ${l.product} » absent du brouillon : ajoutez une ligne produit.` });
        continue;
      }
      try {
        assertQtyFitsUnit(p.name, p.unit, l.qty, "qty");
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        problems.push({ line: l.id, code: e.code, message: e.message });
      }
    } else if (l.type === "member") {
      if (phones.has(l.phone)) problems.push({ line: l.id, code: "member_exists", message: "Ce numéro est déjà dans le brouillon." });
      phones.add(l.phone);
    }
  }
  return problems;
}

export function expenseCategory(l: Extract<DraftLine, { type: "expense" }>): string {
  return l.category ?? classifyExpense(l.label);
}

/** Totals by month of origin (YYYY-MM), integer XAF, rounded like the reports; expenses exclude salaries. */
export function draftSummary(lines: readonly DraftLine[]) {
  const periods: Record<string, MonthTotals> = {};
  const month = (date: string): MonthTotals => (periods[date.slice(0, 7)] ??= { sales: 0, purchases: 0, expenses: 0, salaries: 0 });
  const debts = { owed_to_us: 0, we_owe: 0 };
  let products = 0;
  let stocked = 0;
  let members = 0;
  for (const l of lines) {
    switch (l.type) {
      case "product":
        products++;
        if ((l.stock ?? 0) > 0) stocked++;
        break;
      case "member":
        members++;
        break;
      case "sale":
        month(l.date).sales += lineTotal(l.qty, l.unit_price);
        break;
      case "purchase":
        month(l.date).purchases += lineTotal(l.qty, l.unit_cost);
        break;
      case "expense": {
        const m = month(l.date);
        if (expenseCategory(l) === "salaire") m.salaries += l.amount;
        else m.expenses += l.amount;
        break;
      }
      case "debt":
        debts[l.direction] += l.amount;
        break;
    }
  }
  const sorted = Object.fromEntries(Object.entries(periods).sort(([a], [b]) => a.localeCompare(b)));
  return { products, stocked_products: stocked, members, periods: sorted, debts };
}
