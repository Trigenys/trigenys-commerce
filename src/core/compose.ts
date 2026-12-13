import type { Period } from "./dates.ts";
import { periodLabel } from "./dates.ts";
import { formatQty, formatQtyUnit, formatSigned, formatXaf } from "./money.ts";
import type { SummaryFigures } from "./summary.ts";
import type { StockLine } from "./types.ts";

/** Closed emoji list (cahier tone rules). At most 1 per line and 3 per message. */
export const ALLOWED_EMOJIS = ["✅", "✏️", "⚠️", "📊", "🛒", "📈", "📉", "🎯", "🔔"] as const;
export const MAX_EMOJIS_PER_MESSAGE = 3;

const PREVIOUS: Record<Period, string> = { day: "hier", week: "la semaine dernière", month: "le mois dernier" };
const TITLE: Record<Period, string> = { day: "Bilan de", week: "Bilan de la", month: "Bilan de" };

export type SummaryView = "full" | "seller";

function title(period: Period, date: string): string {
  const label = periodLabel(period, date);
  return period === "week" ? `${TITLE[period]} ${label}` : `${TITLE[period]} ${label}`;
}

function comparisonLine(period: Period, sales: number, prev: SummaryFigures["previous"]): string | null {
  if (!prev.has_activity) return null;
  const diff = sales - prev.sales;
  const when = PREVIOUS[period];
  if (diff > 0) return `📈 Mieux que ${when} : ${formatSigned(diff)} de ventes`;
  if (diff < 0) return `📉 Moins bien que ${when} : ${formatXaf(diff)} de ventes`;
  return `Ventes identiques à ${when}`;
}

/** French, short sentences, no jargon. Sellers get no profit, purchase or expense figures. */
export function composeSummary(period: Period, date: string, f: SummaryFigures, view: SummaryView): string {
  const lines: string[] = [`📊 ${title(period, date)}`];
  lines.push(`Ventes : ${formatXaf(f.sales)}`);
  if (view === "full") {
    lines.push(`Achats : ${formatXaf(f.purchases)}`);
    const unknown = f.unknown_cost_count > 0;
    if (unknown) {
      lines.push(`Bénéfice sur les ventes au coût connu : ${formatXaf(f.profit)}`);
      const n = f.unknown_cost_count;
      lines.push(`Bénéfice indéterminé : ${n} vente${n > 1 ? "s" : ""} sans coût d'achat (${formatXaf(f.unknown_cost_sales)} de ventes). Ajoutez le coût pour le connaître.`);
    } else {
      lines.push(`Bénéfice estimé : ${formatXaf(f.profit)}`);
    }
    if (f.losses > 0) lines.push(`Pertes : ${formatXaf(f.losses)}`);
    if (f.unknown_cost_losses > 0) lines.push(`Pertes sans coût connu : ${f.unknown_cost_losses}, non chiffrées`);
    lines.push(`Dépenses : ${formatXaf(f.expenses)}`);
    const partial = unknown || f.unknown_cost_losses > 0;
    lines.push(`Reste après dépenses${partial ? " (hors coûts inconnus)" : ""} : ${formatXaf(f.net)}`);
    const knownSales = f.sales - f.unknown_cost_sales;
    if (period === "month" && knownSales > 0) {
      lines.push(`Marge : ${Math.round((f.profit / knownSales) * 100)} % des ventes${unknown ? " au coût connu" : ""}`);
    }
  }
  if (f.top_products.length) {
    const top = f.top_products.map((p) => `${p.name} (${formatQtyUnit(p.qty, p.unit)})`).join(", ");
    lines.push(`Les plus vendus : ${top}`);
  }
  if (f.restock.length) lines.push(`⚠️ À racheter : ${f.restock.map((p) => p.name).join(", ")}`);
  if (f.negative_stock.length) {
    lines.push(`Stock négatif à vérifier : ${f.negative_stock.map((p) => `${p.name} (${formatQtyUnit(p.qty, p.unit)})`).join(", ")}`);
  }
  const cmp = comparisonLine(period, f.sales, f.previous);
  if (cmp) lines.push(cmp);
  if (view === "full") {
    if (f.debts.owed_to_us > 0) lines.push(`On vous doit : ${formatXaf(f.debts.owed_to_us)}`);
    if (f.debts.we_owe > 0) lines.push(`Vous devez : ${formatXaf(f.debts.we_owe)}`);
    if (f.missing_prices > 0) {
      lines.push(`Prix manquant sur ${f.missing_prices} vente${f.missing_prices > 1 ? "s" : ""} : le bénéfice peut être plus bas que prévu.`);
    }
  }
  return lines.join("\n");
}

export function composeStockAlert(line: StockLine): string {
  const left = formatQtyUnit(line.qty, line.unit);
  const threshold = line.threshold === null ? "" : ` (seuil : ${formatQtyUnit(line.threshold, line.unit)})`;
  return `⚠️ Stock bas : ${line.name}\nIl en reste ${left}${threshold}. Pensez à en racheter.`;
}

/** Notify rejects empty values, tabs and line breaks in template params (max 250 chars). */
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim().slice(0, 250) || "—";

/** Params of Notify's `daily_summary` template: shop, period, count, total, top_item. */
export function summaryTemplateParams(shopName: string, period: Period, date: string, f: SummaryFigures): Record<string, string> {
  return {
    shop: oneLine(shopName),
    period: oneLine(periodLabel(period, date)),
    count: String(f.sales_count),
    total: formatXaf(f.sales),
    top_item: oneLine(f.top_products[0]?.name ?? "aucun"),
  };
}

/** Params of Notify's `stock_alert` template: shop, product, quantity. */
export function stockAlertTemplateParams(shopName: string, line: StockLine): Record<string, string> {
  return { shop: oneLine(shopName), product: oneLine(line.name), quantity: formatQty(line.qty) };
}

/** Count emojis from the closed list; used by tests and as a runtime guard. */
export function countEmojis(text: string): number {
  let n = 0;
  for (const e of ALLOWED_EMOJIS) n += text.split(e).length - 1;
  return n;
}

/** Welcome sent once to the owner of a shop registered by the Superadmin (ADR-0002, drafts). */
export function composeWelcome(shopName: string, ownerName: string | null): string {
  return [
    ownerName ? `Bonjour ${ownerName},` : "Bonjour,",
    `votre boutique « ${shopName} » est enregistrée.`,
    "Pour commencer, répondez simplement à ce message : vos ventes, achats et dépenses se notent ici.",
  ].join("\n");
}
