import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeHarness, seedShop, addProduct, OWNER, SELLER, MANAGER, STRANGER } from "../support/harness.ts";

describe("AG-09 : annulations entre périodes, ADR-0001", () => {
  it("une annulation en décembre corrige novembre, y compris les ventes du vendeur et les projections", async () => {
    const h = makeHarness({}, "2026-11-30T20:00:00Z");
    const { shop_id } = await seedShop(h);
    const root = `/v1/shops/${shop_id}`;
    const productId = await addProduct(h, shop_id, { name: "Riz", unit: "kg", price: 800, cost: 600 });
    const move = (request_id: string, type: string, qty: number, author_phone: string) =>
      h.call("POST", root + "/movements", { request_id, type, author_phone, items: [{ product: "riz", qty }] });
    assert.equal((await move("entry", "in", 20, OWNER)).status, 201);
    const sale = await move("sale-nov", "out", 3, SELLER);
    assert.equal(sale.status, 201);
    const saleId = sale.body.movement_ids[0];
    assert.equal((await move("kept-nov", "out", 2, MANAGER)).status, 201);
    const get = (endpoint: string, date: string, actor = OWNER, period = "month") =>
      h.call("GET", root + `/${endpoint}?period=${period}&date=${date}`, undefined, { actor });
    const novBefore = await get("sales", "2026-11-30");
    assert.equal(novBefore.body.total, 4000);
    h.clock.set("2026-12-01T10:00:00Z");
    assert.equal((await move("kept-dec", "out", 1, SELLER)).status, 201);
    const cancel = await h.call("POST", root + `/movements/${saleId}/cancel`, { request_id: "cancel-nov", author_phone: MANAGER });
    assert.equal(cancel.status, 201);
    const inverse = h.d1.db.prepare("SELECT business_date, occurred_at, author_phone, cancels_id FROM movements WHERE id=?").get(cancel.body.movement_id) as Record<string, unknown>;
    assert.equal(inverse.business_date, "2026-11-30");
    assert.equal(inverse.occurred_at, "2026-12-01T10:00:00.000Z");
    assert.equal(inverse.author_phone, MANAGER);
    assert.equal(inverse.cancels_id, saleId);
    for (const [date, period, amount, count] of [
      ["2026-11-30", "day", 1600, 1],
      ["2026-11-30", "month", 1600, 1],
      ["2026-12-01", "month", 800, 1],
      ["2026-12-01", "week", 2400, 2],
    ] as const) {
      const sales = await get("sales", date, OWNER, period);
      const summary = await get("summary", date, OWNER, period);
      assert.equal(sales.status, 200);
      assert.equal(summary.status, 200);
      assert.equal(sales.body.total, amount);
      assert.equal(sales.body.count, count);
      assert.equal(summary.body.figures.sales, amount);
      assert.equal(summary.body.figures.sales_count, count);
      assert.equal(summary.body.figures.cogs, amount / 800 * 600);
      assert.equal(summary.body.figures.profit, amount / 800 * 200);
      assert.equal(summary.body.figures.top_products[0].product_id, productId);
      assert.equal(summary.body.figures.top_products[0].sales, amount);
    }
    const own = await get("sales", "2026-11-30", SELLER);
    assert.equal(own.body.count, 0);
    assert.equal(own.body.total, 0);
    assert.equal(own.body.sales.length, 1);
    assert.equal(own.body.sales[0].cancelled, true);
    assert.equal(own.body.sales[0].seller_phone, SELLER);
    const stock = await h.call("GET", root + "/stock", undefined, { actor: OWNER });
    assert.equal(stock.body.stock[0].qty, 17);
    assert.equal((await get("sales", "2026-11-30", STRANGER)).status, 403);
    const writes = h.d1.writes;
    const replay = await h.call("POST", root + `/movements/${saleId}/cancel`, { request_id: "cancel-nov", author_phone: MANAGER });
    assert.equal(replay.status, 200);
    assert.equal(h.d1.writes, writes);
    assert.equal((await get("sales", "2026-11-30")).body.total, 1600);
  });
});
