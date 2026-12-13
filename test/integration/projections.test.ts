import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { D1Store } from "../../src/adapters/d1-store.ts";
import { addDays, periodRange, previousPeriodRange, type Period } from "../../src/core/dates.ts";
import { lineTotal } from "../../src/core/money.ts";
import { projectStock, round3 } from "../../src/core/stock.ts";
import { buildFigures, figuresFromProjections } from "../../src/core/summary.ts";
import type { DebtEntry, Expense, Movement, MovementType, Product } from "../../src/core/types.ts";
import type { WriteOp } from "../../src/ports.ts";
import { SqliteD1 } from "../support/sqlite-d1.ts";

// ADR-0001: the projection tables maintained by triggers must equal the full recomputation from the journal,
// with the historical TS code (buildFigures, computeTotals, topProducts) as the oracle.

const SCRIPTS = join(import.meta.dirname, "..", "..", "scripts");
const CHECK_SQL = readFileSync(join(SCRIPTS, "projections-check.sql"), "utf8");
const REBUILD_SQL = readFileSync(join(SCRIPTS, "projections-rebuild.sql"), "utf8");
const PROJECTIONS = ["stock_levels", "debt_balances", "daily_totals", "daily_product_sales"];
const START = "2026-10-20";
const DAYS = 50;

/** Fixed-seed LCG: a failure is reproducible, never Math.random. */
function lcg(seed: number) {
  let x = seed >>> 0;
  const next = () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(a: T[]): T => a[Math.floor(next() * a.length)]! };
}

let seq = 0;
const id = (p: string) => `${p}_${String(++seq).padStart(6, "0")}`;

async function commit(store: D1Store, ops: WriteOp[]) {
  const rid = id("req");
  return store.commit({ scope: "test", request_id: rid, request_hash: rid, status: 200, response: "{}", created_at: "2026-12-01T00:00:00Z" }, ops);
}

interface World { store: D1Store; d1: SqliteD1; shops: string[]; products: Map<string, Product[]> }

async function seedWorld(d1: SqliteD1, shopCount = 2): Promise<World> {
  const store = new D1Store(d1);
  const shops: string[] = [];
  const products = new Map<string, Product[]>();
  const at = "2026-10-01T00:00:00Z";
  await commit(store, [{ t: "account", account: { id: "acc_1", created_at: at } }]);
  for (let i = 0; i < shopCount; i++) {
    const shopId = `shop_${i}`;
    shops.push(shopId);
    const list: Product[] = ["Riz", "Huile", "Savon", "Sucre", "Lait"].map((name, k) => ({
      id: `${shopId}_p${k}`, shop_id: shopId, name, name_key: name.toLowerCase(), unit: k < 2 ? "kg" : "pièce",
      price: k === 4 ? null : 500 + 250 * k, cost: k === 3 ? null : 300 + 200 * k, threshold: k % 2 ? 5 : null,
      keys: [name.toLowerCase()], aliases: [], created_at: at,
    }));
    products.set(shopId, list);
    await commit(store, [
      { t: "shop", shop: { id: shopId, account_id: "acc_1", name: `Boutique ${i}`, summary_time: "20:00", timezone: "Africa/Douala", created_at: at } },
      ...list.map((product): WriteOp => ({ t: "product", product })),
    ]);
  }
  return { store, d1, shops, products };
}

/** Random journal written through the real write path (D1Store.commit), like the service does. */
async function loadJournal(w: World, ops: number, seed: number) {
  const r = lcg(seed);
  const written: Movement[] = [];
  const cancelled = new Set<string>();
  const whos = ["Mama Ngo", "mama ngo", "MAMA NGO", "Paul", "paul", "Fournisseur A"];
  for (let i = 0; i < ops; i++) {
    const shop = r.pick(w.shops);
    const date = addDays(START, r.int(DAYS));
    const roll = r.next();
    if (roll < 0.62) {
      const p = r.pick(w.products.get(shop)!);
      const type = r.pick<MovementType>(["out", "out", "out", "in", "loss", "adjust"]);
      const qty = p.unit === "kg" ? round3(0.001 + r.next() * 12) : 1 + r.int(9);
      const price = r.next() < 0.15 ? null : r.next() < 0.1 ? 0 : r.pick([p.price ?? 1000, 1, 333, 1001, 999_999, 1_000_000]);
      const cost = r.next() < 0.25 ? null : r.next() < 0.1 ? 0 : r.pick([p.cost ?? 700, 3, 777, 125_000]);
      const signed = type === "in" ? qty : type === "adjust" ? round3((r.next() - 0.5) * 20) : -qty;
      const m: Movement = {
        id: id("mov"), shop_id: shop, product_id: p.id, type, qty: signed, unit_price: price, unit_cost: cost, customer: null,
        author_phone: "+237677000001", source: "test", occurred_at: `${date}T10:00:00Z`, business_date: date,
        batch_id: id("bat"), cancels_id: null, created_at: `${date}T10:00:00Z`,
      };
      assert.equal(await commit(w.store, [{ t: "movement", movement: m }]), "ok");
      written.push(m);
    } else if (roll < 0.74 && written.length > 0) {
      const original = r.pick(written);
      if (cancelled.has(original.id)) continue;
      cancelled.add(original.id);
      const later = addDays(original.business_date, r.int(4));
      const inverse: Movement = {
        ...original, id: id("mov"), qty: -original.qty, source: "cancel", cancels_id: original.id,
        occurred_at: `${later}T18:00:00Z`, created_at: `${later}T18:00:00Z`,
      };
      assert.equal(await commit(w.store, [{ t: "movement", movement: inverse }]), "ok");
    } else if (roll < 0.86) {
      const e: Expense = {
        id: id("exp"), shop_id: shop, amount: 1 + r.int(50_000), label: "transport", category: "transport",
        author_phone: null, occurred_at: `${date}T12:00:00Z`, business_date: date,
      };
      assert.equal(await commit(w.store, [{ t: "expense", expense: e }]), "ok");
    } else {
      const who = r.pick(whos);
      const entry: DebtEntry = {
        id: id("debt"), shop_id: shop, who, who_key: who.toLowerCase(), direction: r.pick(["owed_to_us", "we_owe"] as const),
        kind: r.next() < 0.6 ? "new" : "repayment", amount: 1 + r.int(80_000), author_phone: null,
        created_at: `${date}T13:00:00Z`, business_date: date,
      };
      assert.equal(await commit(w.store, [{ t: "debt", entry }]), "ok");
    }
  }
}

function drift(d1: SqliteD1): Record<string, number> {
  const rows = d1.db.prepare(CHECK_SQL).all() as Array<{ projection: string; drift: number }>;
  return Object.fromEntries(rows.map((r) => [r.projection, Number(r.drift)]));
}

const NO_DRIFT = Object.fromEntries(PROJECTIONS.map((p) => [p, 0]));

/** qty is a REAL sum: compared at 3 decimals, as it is read (the summation order changes the last bits). */
function snapshot(d1: SqliteD1): string {
  const rows = PROJECTIONS.map((t) => d1.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all());
  return JSON.stringify(rows, (k, v) => (k === "qty" ? round3(v) : v));
}

/** Every read served by the projections equals the oracle recomputed from the journal. */
async function assertEquivalent(w: World) {
  assert.deepEqual(drift(w.d1), NO_DRIFT);
  for (const shop of w.shops) {
    const products = w.products.get(shop)!;
    const stock = await w.store.stock(shop);
    const debts = await w.store.debtBalances(shop);
    const all = await w.store.movementsBetween(shop, "0000-01-01", "9999-12-31");
    const oracleStock = projectStock(all);
    assert.deepEqual([...stock].sort(), [...oracleStock].map(([k, v]) => [k, round3(v)]).sort(), `stock ${shop}`);
    const oracleDebts = w.d1.db.prepare(
      "SELECT MAX(who) AS who, direction, SUM(CASE kind WHEN 'new' THEN amount ELSE -amount END) AS balance " +
        "FROM debt_entries WHERE shop_id = ? GROUP BY who_key, direction ORDER BY who_key",
    ).all(shop);
    assert.equal(JSON.stringify(debts), JSON.stringify(oracleDebts), `debts ${shop}`);
    for (let k = -2; k < DAYS + 5; k += 3) {
      const date = addDays(START, k);
      for (const period of ["day", "week", "month"] as Period[]) {
        const range = periodRange(period, date);
        const prev = previousPeriodRange(period, date);
        const expected = buildFigures({
          movements: await w.store.movementsBetween(shop, range.from, range.to),
          expenses: await w.store.expensesBetween(shop, range.from, range.to),
          previousMovements: await w.store.movementsBetween(shop, prev.from, prev.to),
          previousExpenses: await w.store.expensesBetween(shop, prev.from, prev.to),
          products, stock, debts,
        });
        const actual = figuresFromProjections({
          days: await w.store.dailyTotals(shop, range.from, range.to),
          previousDays: await w.store.dailyTotals(shop, prev.from, prev.to),
          productSales: await w.store.productSales(shop, range.from, range.to),
          products, stock, debts,
        });
        // JSON.stringify: same key order and no -0/0 distinction, as served by the API.
        assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${shop} ${period} ${date}`);
      }
    }
  }
}

describe("état des comptes matérialisé (ADR-0001)", () => {
  it("équivalence : projections tenues par triggers = recalcul complet (oracle TS), plusieurs boutiques et jours", async () => {
    for (const seed of [1, 7, 2026]) {
      const w = await seedWorld(SqliteD1.withMigrations(), 3);
      await loadJournal(w, 350, seed);
      await assertEquivalent(w);
    }
  });

  it("remplissage initial : un journal existant avant 0003 donne les mêmes projections ; rebuild idempotent", async () => {
    const d1 = SqliteD1.withMigrations(undefined, (f) => f < "0003");
    const w = await seedWorld(d1);
    await loadJournal(w, 300, 42);
    d1.migrate(undefined, (f) => f.startsWith("0003"));
    await assertEquivalent(w);
    const afterMigration = snapshot(d1);
    d1.db.exec(REBUILD_SQL);
    d1.db.exec(REBUILD_SQL);
    assert.equal(snapshot(d1), afterMigration, "un second remplissage ne change rien");
    assert.deepEqual(drift(d1), NO_DRIFT);
    await loadJournal(w, 80, 43); // the triggers keep going after the back-fill
    await assertEquivalent(w);
  });

  it("le contrôle repère toute dérive, et le rebuild la répare", async () => {
    const w = await seedWorld(SqliteD1.withMigrations());
    await loadJournal(w, 200, 9);
    const clean = snapshot(w.d1);
    const corruptions: Array<[string, string]> = [
      ["stock_levels", "UPDATE stock_levels SET qty = qty + 1 WHERE (shop_id, product_id) IN (SELECT shop_id, product_id FROM stock_levels LIMIT 1)"],
      ["debt_balances", "UPDATE debt_balances SET balance = balance - 1 WHERE who_key = (SELECT MIN(who_key) FROM debt_balances)"],
      ["daily_totals", "UPDATE daily_totals SET losses = losses + 1 WHERE business_date = (SELECT MIN(business_date) FROM daily_totals)"],
      ["daily_product_sales", "DELETE FROM daily_product_sales WHERE business_date = (SELECT MAX(business_date) FROM daily_product_sales)"],
    ];
    for (const [table, sql] of corruptions) {
      w.d1.db.exec(sql);
      const found = drift(w.d1);
      assert.ok(found[table]! > 0, `${table} : dérive non repérée`);
      w.d1.db.exec(REBUILD_SQL);
      assert.deepEqual(drift(w.d1), NO_DRIFT);
      assert.equal(snapshot(w.d1), clean);
    }
    await assertEquivalent(w);
  });

  it("journaux append-only : UPDATE et DELETE refusés par le schéma", async () => {
    const w = await seedWorld(SqliteD1.withMigrations());
    await loadJournal(w, 60, 3);
    for (const table of ["movements", "expenses", "debt_entries"]) {
      assert.throws(() => w.d1.db.exec(`UPDATE ${table} SET business_date = '2000-01-01'`), /append-only/, `UPDATE ${table}`);
      assert.throws(() => w.d1.db.exec(`DELETE FROM ${table}`), /append-only/, `DELETE ${table}`);
    }
    await assertEquivalent(w);
  });

  it("annulation un autre jour : seul le jour d'origine baisse et reste listé à 0", async () => {
    const w = await seedWorld(SqliteD1.withMigrations(), 1);
    const p = w.products.get("shop_0")![2]!;
    const sale: Movement = {
      id: id("mov"), shop_id: "shop_0", product_id: p.id, type: "out", qty: -2, unit_price: null, unit_cost: null, customer: null,
      author_phone: "+237677000001", source: "test", occurred_at: "2026-11-02T10:00:00Z", business_date: "2026-11-02",
      batch_id: id("bat"), cancels_id: null, created_at: "2026-11-02T10:00:00Z",
    };
    await commit(w.store, [{ t: "movement", movement: sale }]);
    await commit(w.store, [{ t: "movement", movement: { ...sale, id: id("mov"), qty: 2, cancels_id: sale.id, occurred_at: "2026-11-04T09:00:00Z" } }]);
    const f = figuresFromProjections({
      days: await w.store.dailyTotals("shop_0", "2026-11-01", "2026-11-30"), previousDays: [],
      productSales: await w.store.productSales("shop_0", "2026-11-01", "2026-11-30"),
      products: w.products.get("shop_0")!, stock: await w.store.stock("shop_0"), debts: [],
    });
    assert.deepEqual(f.sales_by_day, [{ date: "2026-11-02", sales: 0 }]);
    assert.equal(f.sales_count, 0);
    assert.equal(f.missing_prices, 0);
    assert.equal(f.unknown_cost_count, 0);
    assert.deepEqual(f.top_products, []);
    assert.equal((await w.store.stock("shop_0")).get(p.id), 0);
  });

  it("atomicité : rejeu, double annulation et batch en échec laissent les projections intactes", async () => {
    const w = await seedWorld(SqliteD1.withMigrations(), 1);
    await loadJournal(w, 40, 5);
    const original = (await w.store.movementsBetween("shop_0", "0000-01-01", "9999-12-31")).find((m) => m.cancels_id === null)!;
    const inverse = (): WriteOp => ({ t: "movement", movement: { ...original, id: id("mov"), qty: -original.qty, cancels_id: original.id } });
    await commit(w.store, [inverse()]).catch(() => undefined); // may already be cancelled by the random journal
    const before = snapshot(w.d1);
    await assert.rejects(commit(w.store, [inverse()]), /annulé/);
    const rec = { scope: "test", request_id: "fixed", request_hash: "h", status: 200, response: "{}", created_at: "x" };
    const sale = (): WriteOp => ({ t: "movement", movement: { ...original, id: id("mov"), type: "out", qty: -1, cancels_id: null } });
    assert.equal(await w.store.commit(rec, [sale()]), "ok");
    const afterFirst = snapshot(w.d1);
    assert.notEqual(afterFirst, before);
    assert.equal(await w.store.commit(rec, [sale()]), "conflict"); // replayed request_id: nothing written
    await assert.rejects(commit(w.store, [{ t: "movement", movement: { ...original, id: id("mov"), product_id: "inconnu", cancels_id: null } }]));
    assert.equal(snapshot(w.d1), afterFirst);
    await assertEquivalent(w);
  });

  it("arrondi : movement_values reproduit Math.round (lineTotal) exactement", () => {
    const d1 = SqliteD1.withMigrations();
    const r = lcg(123);
    const cases: Array<[number, number]> = [[2.5, 1001], [0.333, 3], [1.005, 1000], [0.5, 1], [0.001, 499], [0.001, 500], [12.345, 999_999]];
    for (let i = 0; i < 10_000; i++) cases.push([round3(0.001 + r.next() * 50), r.int(1_000_001)]);
    d1.db.exec("PRAGMA foreign_keys = OFF; DROP TRIGGER trg_movements_projections; BEGIN");
    const ins = d1.db.prepare(
      "INSERT INTO movements (id, shop_id, product_id, type, qty, unit_price, unit_cost, author_phone, source, occurred_at, business_date, batch_id, created_at) " +
        "VALUES (?, 's', 'p', 'out', ?, ?, ?, 'a', 't', 'x', '2026-12-01', 'b', 'x')",
    );
    cases.forEach(([q, p], i) => ins.run(`m${i}`, -q, p, p));
    d1.db.exec("COMMIT");
    const rows = d1.db.prepare("SELECT id, sales, cogs FROM movement_values ORDER BY CAST(substr(id, 2) AS INTEGER)").all() as Array<{ sales: number; cogs: number }>;
    const bad = cases.filter(([q, p], i) => rows[i]!.sales !== lineTotal(q, p) || rows[i]!.cogs !== lineTotal(q, p));
    assert.deepEqual(bad, []);
  });
});
