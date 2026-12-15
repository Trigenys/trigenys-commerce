import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeHarness, seedShop, addProduct, OWNER, MANAGER, SELLER, STRANGER, TOKEN_NOTIFY } from "../support/harness.ts";

describe("lectures liées à un membre actif (AG-03)", () => {
  const routes = ["stock", "debts", "summary?period=day", "sales?period=day"];

  it("refuse l'absence d'acteur, un acteur inconnu et un jeton Notify", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    for (const route of routes) {
      const path = `/v1/shops/${shop_id}/${route}`;
      const missing = await h.call("GET", path);
      assert.equal(missing.status, 403, route);
      assert.equal(missing.body.error.code, "actor_required");
      const stranger = await h.call("GET", path, undefined, { actor: STRANGER });
      assert.equal(stranger.status, 403, route);
      assert.equal(stranger.body.error.code, "not_member");
      assert.equal((await h.call("GET", path, undefined, { actor: OWNER, token: TOKEN_NOTIFY })).status, 403);
    }
  });

  it("préserve stock, bilan autorisé et ventes personnelles ; interdit les dettes au vendeur", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    await addProduct(h, shop_id, { name: "Savon", price: 500, cost: 300, unit: "pièce" });
    for (const actor of [OWNER, MANAGER]) {
      for (const route of routes) {
        assert.equal((await h.call("GET", `/v1/shops/${shop_id}/${route}`, undefined, { actor })).status, 200);
      }
    }
    const stock = await h.call("GET", `/v1/shops/${shop_id}/stock`, undefined, { actor: SELLER });
    assert.equal(stock.status, 200);
    assert.equal("cost" in stock.body.stock[0], false);
    assert.equal((await h.call("GET", `/v1/shops/${shop_id}/debts`, undefined, { actor: SELLER })).status, 403);
    const summary = await h.call("GET", `/v1/shops/${shop_id}/summary?period=day`, undefined, { actor: SELLER });
    assert.equal(summary.status, 200);
    assert.equal(summary.body.view, "seller");
    const sales = await h.call("GET", `/v1/shops/${shop_id}/sales?period=day`, undefined, { actor: SELLER });
    assert.equal(sales.status, 200);
    const other = await h.call("GET", `/v1/shops/${shop_id}/sales?period=day&seller=${encodeURIComponent(OWNER)}`, undefined, { actor: SELLER });
    assert.equal(other.status, 403);
  });

  it("refuse un propriétaire d'une autre boutique et révoque immédiatement les lectures", async () => {
    const h = makeHarness();
    const { shop_id } = await seedShop(h);
    const other = await h.call("POST", "/v1/accounts", { request_id: "other-account", owner_phone: STRANGER, owner_name: "Autre", shop_name: "Autre boutique" });
    assert.equal(other.status, 201);
    for (const route of routes) {
      assert.equal((await h.call("GET", `/v1/shops/${other.body.shop_id}/${route}`, undefined, { actor: OWNER })).status, 403);
      assert.equal((await h.call("GET", `/v1/shops/${shop_id}/${route}`, undefined, { actor: STRANGER })).status, 403);
    }
    const removed = await h.call("POST", `/v1/shops/${shop_id}/members/${encodeURIComponent(MANAGER)}/remove`, { request_id: "remove-reader", author_phone: OWNER });
    assert.equal(removed.status, 200);
    for (const route of routes) {
      const response = await h.call("GET", `/v1/shops/${shop_id}/${route}`, undefined, { actor: MANAGER });
      assert.equal(response.status, 403, route);
      assert.equal(response.body.error.code, "not_member");
    }
  });
});
