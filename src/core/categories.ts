import { nameKey } from "./normalize.ts";

/** Keyword -> category. First match wins; order matters. */
const RULES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["loyer", ["loyer", "bail", "location"]],
  ["salaire", ["salaire", "paie", "employe", "aide"]],
  ["transport", ["transport", "taxi", "moto", "essence", "carburant", "livraison", "bus"]],
  ["électricité et eau", ["electricite", "courant", "eneo", "camwater", "eau", "facture"]],
  ["téléphone", ["telephone", "credit", "forfait", "internet", "data"]],
  ["marchandise", ["marchandise", "achat", "fournisseur", "stock", "carton"]],
  ["taxes", ["taxe", "impot", "mairie", "patente", "amende"]],
  ["entretien", ["reparation", "entretien", "nettoyage", "peinture"]],
];

export const DEFAULT_CATEGORY = "autre";

export function classifyExpense(label: string): string {
  const tokens = new Set(nameKey(label).split(" "));
  for (const [category, words] of RULES) {
    if (words.some((w) => tokens.has(nameKey(w)))) return category;
  }
  return DEFAULT_CATEGORY;
}
