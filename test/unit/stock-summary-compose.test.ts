import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { crossesThreshold, deltaFor, projectStock, resolveProduct, round3, sameUnit, unknownProductError } from "../../src/core/stock.ts";
import { buildFigures, computeTotals } from "../../src/core/summary.ts";
import { ALLOWED_EMOJIS, MAX_EMOJIS_PER_MESSAGE, composeStockAlert, composeSummary, countEmojis, stockAlertTemplateParams, summaryTemplateParams } from "../../src/core/compose.ts";
import { classifyExpense } from "../../src/core/categories.ts";
import { canCancelAny, canManageMember, canSeeMargins, receivesReports } from "../../src/core/roles.ts";
import { DomainError } from "../../src/core/errors.ts";
import type { DebtBalance, Expense, Movement, Product } from "../../src/core/types.ts";

const product = (over: Partial<Product> = {}): Product => ({
  id: "p1", shop_id: "s1", name: "Savon", name_key: "savon", unit: "pièce", price: 500, cost: 300, threshold: 5,
  keys: ["savon", "sabon"], aliases: ["sabon"], created_at: "2026-12-01T00:00:00Z", ...over,
});
let seq = 0;
const mv = (over: Partial<Movement>): Movement => ({
  id: `m${++seq}`, shop_id: "s1", product_id: "p1", type: "out", qty: -1, unit_price: 500, unit_cost: 300, author_phone: "+237677000003",
  source: "text", occurred_at: "2026-12-09T10:00:00Z", business_date: "2026-12-09", batch_id: "b1", cancels_id: null, customer: null, created_at: "2026-12-09T10:00:00Z", ...over,
});
const expense = (amount: number): Expense => ({
  id: "e1", shop_id: "s1", amount, label: "transport", category: "transport", author_phone: null, occurred_at: "2026-12-09T10:00:00Z", business_date: "2026-12-09",
} as Expense);

describe("stock", () => {
  it("projection = somme des deltas signés, sans erreur flottante", () => {
    const s = projectStock([{ product_id: "a", qty: 0.1 }, { product_id: "a", qty: 0.2 }, { product_id: "b", qty: -3 }]);
    assert.equal(s.get("a"), 0.3);
    assert.equal(s.get("b"), -3);
    assert.equal(round3(1.00049), 1);
  });
  it("delta par type de mouvement ; l'inventaire fixe le stock compté", () => {
    assert.equal(deltaFor("in", 5, 10), 5);
    assert.equal(deltaFor("out", 5, 10), -5);
    assert.equal(deltaFor("loss", 2, 10), -2);
    assert.equal(deltaFor("adjust", 7, 10), -3);
    assert.equal(deltaFor("adjust", 12, 10), 2);
  });
  it("franchissement du seuil : une seule fois, vers le bas", () => {
    assert.ok(crossesThreshold(5, 6, 5));
    assert.ok(crossesThreshold(5, 20, 0));
    assert.ok(!crossesThreshold(5, 5, 3), "déjà sous le seuil");
    assert.ok(!crossesThreshold(5, 3, 8));
    assert.ok(!crossesThreshold(null, 10, 0));
  });
  it("résolution par nom, alias, casse et accents", () => {
    const list = [product(), product({ id: "p2", name: "Crème", name_key: "creme", keys: ["creme"], aliases: [] })];
    assert.equal(resolveProduct("SABON", list)?.id, "p1");
    assert.equal(resolveProduct("crème", list)?.id, "p2");
    assert.equal(resolveProduct("Creme", list)?.id, "p2");
    assert.equal(resolveProduct("???", list), null);
    assert.equal(resolveProduct("riz", list), null);
  });
  it("produit inconnu : erreur 422 avec candidats", () => {
    const e = unknownProductError(["savonn"], [product()]);
    assert.ok(e instanceof DomainError);
    assert.equal(e.status, 422);
    assert.equal(e.code, "unknown_product");
  });
  it("unités comparées sans casse ni accent", () => {
    assert.ok(sameUnit("Pièce", "piece"));
    assert.ok(!sameUnit("kg", "litre"));
  });
});

describe("totaux", () => {
  it("ventes, achats, bénéfice, pertes, dépenses", () => {
    const t = computeTotals(
      [
        mv({ type: "in", qty: 50, unit_price: null, unit_cost: 300 }),
        mv({ type: "out", qty: -10, unit_price: 500, unit_cost: 300 }),
        mv({ type: "loss", qty: -2, unit_price: null, unit_cost: 300 }),
      ],
      [expense(1000)],
    );
    assert.equal(t.sales, 5000);
    assert.equal(t.purchases, 15000);
    assert.equal(t.profit, 2000);
    assert.equal(t.losses, 600);
    assert.equal(t.expenses, 1000);
  });
  it("une vente annulée (quantité inversée) s'annule dans les totaux", () => {
    const t = computeTotals([mv({ qty: -4 }), mv({ qty: 4, cancels_id: "x" })], []);
    assert.equal(t.sales, 0);
    assert.equal(t.profit, 0);
  });
  it("compte les ventes sans prix", () => {
    const t = computeTotals([mv({ unit_price: null })], []);
    assert.equal(t.missing, 1);
  });
});

describe("composition du bilan", () => {
  const debts: DebtBalance[] = [{ who: "Paul", direction: "owed_to_us", balance: 3000 }];
  const figures = (prevActive = true) =>
    buildFigures({
      movements: [mv({ type: "in", qty: 50, unit_price: null }), mv({ qty: -10 })],
      expenses: [expense(1000)],
      previousMovements: prevActive ? [mv({ qty: -8, business_date: "2026-12-08" })] : [],
      previousExpenses: [],
      products: [product()],
      stock: new Map([["p1", 3]]),
      debts,
    });

  it("paramètres des modèles Notify : clés du contrat, valeurs non vides sur une ligne", () => {
    const f = buildFigures({
      movements: [mv({ qty: -2 }), mv({ qty: -1 }), mv({ qty: 1 }), mv({ type: "in", qty: 5 })], // 2 ventes, 1 annulation, 1 entrée
      expenses: [], previousMovements: [], previousExpenses: [], products: [product()], stock: new Map(), debts: [],
    });
    assert.equal(f.sales_count, 1);
    assert.deepEqual(summaryTemplateParams("Chez\tAwa\n", "day", "2026-12-09", f), {
      shop: "Chez Awa", period: "mercredi 9 décembre", count: "1", total: "1 000 XAF", top_item: "Savon",
    });
    const empty = buildFigures({ movements: [mv({ type: "in", qty: 5 })], expenses: [], previousMovements: [], previousExpenses: [], products: [product()], stock: new Map(), debts: [] });
    assert.equal(summaryTemplateParams("A", "day", "2026-12-09", empty).top_item, "aucun");
    assert.deepEqual(stockAlertTemplateParams("Chez Awa", { product_id: "p1", name: "Savon", qty: 3, unit: "pièce", threshold: 5, below_threshold: true, negative: false }), {
      shop: "Chez Awa", product: "Savon", quantity: "3",
    });
  });

  it("vue complète : marges, dépenses, dettes, à racheter, comparaison", () => {
    const t = composeSummary("day", "2026-12-09", figures(), "full");
    assert.match(t, /Ventes : 5 000 XAF/);
    assert.match(t, /Bénéfice estimé : 2 000 XAF/);
    assert.match(t, /Dépenses : 1 000 XAF/);
    assert.match(t, /À racheter : Savon/);
    assert.match(t, /On vous doit : 3 000 XAF/);
    assert.match(t, /Mieux que hier : \+1 000 XAF/);
  });
  it("vue vendeur : jamais de marge, d'achat, de dépense ni de dette", () => {
    const t = composeSummary("day", "2026-12-09", figures(), "seller");
    assert.match(t, /Ventes : 5 000 XAF/);
    assert.doesNotMatch(t, /Bénéfice|Achats|Dépenses|Marge|Reste après|On vous doit|Vous devez/);
  });
  it("le bilan du mois affiche la marge en pourcentage", () => {
    const t = composeSummary("month", "2026-12-09", figures(), "full");
    assert.match(t, /Marge : 40 % des ventes/);
  });
  it("règles de ton : liste d'emojis fermée, 1 par ligne, 3 par message", () => {
    for (const view of ["full", "seller"] as const) {
      for (const p of ["day", "week", "month"] as const) {
        const t = composeSummary(p, "2026-12-09", figures(), view);
        assert.ok(countEmojis(t) <= MAX_EMOJIS_PER_MESSAGE, `${p}/${view}: trop d'emojis`);
        for (const line of t.split("\n")) assert.ok(countEmojis(line) <= 1, `plusieurs emojis: ${line}`);
        const stripped = ALLOWED_EMOJIS.reduce((s, e) => s.split(e).join(""), t);
        assert.doesNotMatch(stripped, /\p{Extended_Pictographic}/u, `emoji hors liste dans ${p}/${view}`);
      }
    }
    const alert = composeStockAlert({ product_id: "p1", name: "Savon", qty: 3, unit: "pièce", threshold: 5, below_threshold: true, negative: false });
    assert.ok(countEmojis(alert) <= 1);
    assert.match(alert, /Il en reste 3 pièces \(seuil : 5 pièces\)/);
  });
});

describe("catégories de dépenses", () => {
  it("déduit la catégorie du libellé, sinon « autre »", () => {
    assert.equal(classifyExpense("Loyer de décembre"), "loyer");
    assert.equal(classifyExpense("taxi pour livraison"), "transport");
    assert.equal(classifyExpense("facture ENEO"), "électricité et eau");
    assert.equal(classifyExpense("cadeau"), "autre");
  });
});

describe("rôles", () => {
  it("le vendeur ne voit pas les marges et ne reçoit pas les rapports", () => {
    assert.ok(canSeeMargins("owner") && canSeeMargins("manager"));
    assert.ok(!canSeeMargins("seller") && !canSeeMargins(null));
    assert.ok(receivesReports("owner") && !receivesReports("seller"));
    assert.ok(canCancelAny("manager") && !canCancelAny("seller"));
  });
  it("gestion des membres : le patron gère tous sauf un autre patron ; le gérant les vendeurs", () => {
    assert.ok(canManageMember("owner", "manager"));
    assert.ok(!canManageMember("owner", "owner"));
    assert.ok(canManageMember("manager", "seller"));
    assert.ok(!canManageMember("manager", "manager"));
    assert.ok(!canManageMember("seller", "seller"));
  });
});

describe("coût d'achat inconnu et stock négatif", () => {
  const base = { expenses: [], previousMovements: [], previousExpenses: [], products: [product()], debts: [] };

  it("un coût inconnu n'est jamais compté à zéro : bénéfice sur ventes au coût connu seulement", () => {
    const t = computeTotals([mv({ qty: -2 }), mv({ qty: -3, unit_cost: null }), mv({ qty: 1, unit_cost: null })], []);
    assert.equal(t.sales, 1000 + 1500 - 500);
    assert.equal(t.cogs, 600);
    assert.equal(t.profit, 400); // 1000 - 600, sans les 1000 de ventes au coût inconnu
    assert.equal(t.unknown_cost_sales, 1000);
    assert.equal(t.unknown_cost_count, 0); // 1 vente puis son annulation
    const t2 = computeTotals([mv({ qty: -3, unit_cost: null })], []);
    assert.equal(t2.unknown_cost_count, 1);
    assert.equal(t2.profit, 0);
  });

  it("perte au coût inconnu : comptée à part, non chiffrée", () => {
    const t = computeTotals([mv({ type: "loss", qty: -2, unit_cost: null }), mv({ type: "loss", qty: -1 })], []);
    assert.equal(t.losses, 300);
    assert.equal(t.unknown_cost_losses, 1);
  });

  it("bilan : bénéfice indéterminé affiché, jamais un « bénéfice estimé » trompeur", () => {
    const f = buildFigures({ ...base, movements: [mv({ qty: -2 }), mv({ qty: -3, unit_cost: null })], stock: new Map([["p1", 4]]) });
    const t = composeSummary("month", "2026-12-09", f, "full");
    assert.match(t, /Bénéfice sur les ventes au coût connu : 400 XAF/);
    assert.match(t, /Bénéfice indéterminé : 1 vente sans coût d'achat \(1 500 XAF de ventes\)/);
    assert.match(t, /Reste après dépenses \(hors coûts inconnus\) : 400 XAF/);
    assert.match(t, /Marge : 40 % des ventes au coût connu/);
    assert.doesNotMatch(t, /Bénéfice estimé/);
    assert.doesNotMatch(composeSummary("month", "2026-12-09", f, "seller"), /Bénéfice/);
  });

  it("bilan : les articles en stock négatif sont listés, vendeur compris", () => {
    const f = buildFigures({ ...base, movements: [mv({ qty: -2 })], stock: new Map([["p1", -4]]) });
    assert.deepEqual(f.negative_stock.map((p) => p.qty), [-4]);
    for (const view of ["full", "seller"] as const) {
      assert.match(composeSummary("day", "2026-12-09", f, view), /Stock négatif à vérifier : Savon \(-4 pièces\)/);
    }
    const ok = buildFigures({ ...base, movements: [mv({ qty: -2 })], stock: new Map([["p1", 0]]) });
    assert.equal(ok.negative_stock.length, 0);
    assert.doesNotMatch(composeSummary("day", "2026-12-09", ok, "full"), /Stock négatif/);
  });
});
